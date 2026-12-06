// Demonstrates: a worker wrapper that classifies every failure as retry or stop before BullMQ sees it, binds logs to tenant and job, and drains in-flight work on shutdown.
// Copied from the production source. Added: this header. References to private project docs were reworded. Not runnable on its own.

// Guarantees for every registered handler: a throw never becomes an unhandled
// rejection that kills the worker, every log line is bound to tenantId, and retry
// is decided from the error type rather than guessed.

import { UnrecoverableError, Worker, type Job } from "bullmq";
import type { Logger } from "pino";

import {
  AIProviderError,
  ChannelAuthError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  QuotaExceededError,
  RateLimitedError,
  TenantNotFoundError,
  ValidationError,
  isAppError,
} from "../errors/index.js";
import { childLogger, logger } from "../observability/logger.js";
import { createBlockingConnection, QUEUE_PREFIX } from "./connection.js";
import {
  MissingTenantScopeError,
  assertTenantScoped,
  type JobPayloadFor,
  type JobProgress,
  type QueueName,
} from "./job.types.js";
import { CONCURRENCY } from "./queues.js";

export interface RetryDecision {
  retry: boolean;
  // Logged so "why did this not retry" is answerable.
  reason: string;
}

// An unrecognised error retries: unknown faults are more often transient, and the
// attempts ceiling bounds the damage. isOperational is deliberately not a blanket
// no-retry signal — InternalError also carries transient Qdrant/Mongo outages.
// Determinism is what decides, not severity.
export function classifyFailure(error: unknown): RetryDecision {
  // Never retried: the payload is frozen at enqueue time, so it cannot acquire a
  // tenantId between attempts and every retry fails identically.
  if (error instanceof MissingTenantScopeError) {
    return { retry: false, reason: "missing_tenant_scope" };
  }

  // Quota will not have refilled in two seconds; retrying turns one honest
  // "out of allowance" into three failure alerts.
  if (error instanceof QuotaExceededError) {
    return { retry: false, reason: `quota_exceeded:${error.meter}` };
  }

  // Only the tenant can fix this, by reconnecting the channel.
  if (error instanceof ChannelAuthError) {
    return { retry: false, reason: `channel_auth:${error.channel}` };
  }

  // The provider layer knows which of its failures are worth repeating: a 429 or
  // timeout yes, a malformed-request rejection no.
  if (error instanceof AIProviderError) {
    return {
      retry: error.retryable,
      reason: `ai_provider:${error.provider}:${error.retryable ? "retryable" : "permanent"}`,
    };
  }

  // Deterministic given the same payload — the payload does not change on retry.
  if (
    error instanceof ValidationError ||
    error instanceof NotFoundError ||
    error instanceof TenantNotFoundError ||
    error instanceof ForbiddenError ||
    error instanceof ConflictError
  ) {
    return { retry: false, reason: `deterministic:${error.code}` };
  }

  // Backoff is exactly the right response here.
  if (error instanceof RateLimitedError) {
    return { retry: true, reason: "rate_limited" };
  }

  return { retry: true, reason: isAppError(error) ? `app_error:${error.code}` : "unknown" };
}

export interface JobContext {
  // Bound to { tenantId, jobId, queue, attempt }. Use this, not the root logger.
  log: Logger;
  jobId: string;
  // 1 on the first run.
  attempt: number;
  // Failures here are swallowed; progress is cosmetic.
  reportProgress: (progress: JobProgress) => Promise<void>;
}

export type JobHandler<K extends QueueName> = (
  payload: JobPayloadFor<K>,
  context: JobContext,
) => Promise<void>;

export interface WorkerOptions {
  concurrency?: number;
  // Raise above the 30s default for handlers whose single step can run longer;
  // BullMQ renews the lock itself, but only while the event loop is free.
  lockDurationMs?: number;
  limiter?: { max: number; duration: number };
}

export function createWorker<K extends QueueName>(
  name: K,
  handler: JobHandler<K>,
  options: WorkerOptions = {},
): Worker<JobPayloadFor<K>> {
  const worker = new Worker<JobPayloadFor<K>>(
    name,
    async (job: Job<JobPayloadFor<K>>) => {
      const payload = job.data;
      const jobId = job.id ?? "unknown";
      const attempt = job.attemptsMade + 1;

      // Classified here, not left to propagate: this runs before the handler's
      // try/catch, so a bare throw would reach BullMQ unclassified and spend the
      // whole attempts budget on a payload that can never gain a tenantId.
      try {
        assertTenantScoped(payload);
      } catch (error) {
        const { retry, reason } = classifyFailure(error);
        logger.error(
          { err: error, queue: name, jobId, attempt, reason, willRetry: retry },
          "job rejected before handler",
        );
        if (!retry) {
          throw new UnrecoverableError(
            error instanceof Error ? error.message : `Job failed (${reason})`,
          );
        }
        throw error;
      }

      const log = childLogger({ tenantId: payload.tenantId, requestId: payload.requestId }).child({
        queue: name,
        jobId,
        attempt,
      });

      const context: JobContext = {
        log,
        jobId,
        attempt,
        reportProgress: async (progress) => {
          try {
            await job.updateProgress(progress);
          } catch (error) {
            // Cosmetic: losing progress must not fail work that succeeded.
            log.warn({ err: error }, "failed to report job progress");
          }
        },
      };

      const startedAt = Date.now();
      log.debug("job started");

      try {
        await handler(payload, context);
        log.info({ durationMs: Date.now() - startedAt }, "job completed");
      } catch (error) {
        const { retry, reason } = classifyFailure(error);
        const willRetry = retry && attempt < (job.opts.attempts ?? 1);

        // Operational failures are the tenant's situation, not our outage: warn, no stack.
        const level = isAppError(error) && error.isOperational ? "warn" : "error";
        log[level](
          {
            err: error,
            durationMs: Date.now() - startedAt,
            reason,
            willRetry,
            ...(isAppError(error) && error.context ? { context: error.context } : {}),
          },
          "job failed",
        );

        if (!retry) {
          // BullMQ's signal to stop immediately regardless of `attempts`.
          throw new UnrecoverableError(
            error instanceof Error ? error.message : `Job failed (${reason})`,
          );
        }

        // Rethrown so BullMQ applies the queue's backoff and attempt count.
        throw error;
      }
    },
    {
      connection: createBlockingConnection(),
      prefix: QUEUE_PREFIX,
      concurrency: options.concurrency ?? CONCURRENCY[name],
      ...(options.lockDurationMs ? { lockDuration: options.lockDurationMs } : {}),
      ...(options.limiter ? { limiter: options.limiter } : {}),
      autorun: true,
    },
  );

  // Worker-level faults land here, not in the processor; without a listener they
  // become an unhandled 'error' event and kill the process.
  worker.on("error", (error: Error) => {
    logger.error({ err: error, queue: name }, "worker error");
  });

  // Only for what the processor cannot log itself: a job that failed before it ran.
  worker.on("failed", (job, error) => {
    if (job) return;
    logger.error({ err: error, queue: name }, "job failed with no job reference");
  });

  worker.on("stalled", (jobId) => {
    logger.warn({ queue: name, jobId }, "job stalled and will be reclaimed");
  });

  return worker;
}

// A factory closure, not the handler itself: that keeps each handler's payload type
// bound at registration, so the map needs no cast.
const registry = new Map<QueueName, () => Worker>();

let running: Worker[] = [];

// Called by feature modules at wiring time; does not start anything.
export function registerHandler<K extends QueueName>(
  name: K,
  handler: JobHandler<K>,
  options: WorkerOptions = {},
): void {
  if (registry.has(name)) {
    // Two handlers on one queue would split jobs unpredictably; fail loudly at boot.
    throw new Error(`A handler is already registered for queue "${name}"`);
  }
  registry.set(name, () => createWorker(name, handler, options));
}

// Never called at import time: the API process, tests and the worker process all
// import this module, and only some of them should consume jobs.
export function startWorkers(): Worker[] {
  if (running.length > 0) return running;

  if (registry.size === 0) {
    logger.warn("startWorkers() called with no registered handlers; no jobs will be processed");
  }

  running = [...registry.values()].map((start) => start());
  logger.info({ queues: [...registry.keys()] }, "workers started");
  return running;
}

export function runningWorkerCount(): number {
  return running.length;
}

// close() without force waits for in-flight jobs; killing them mid-flight would
// leave a half-written import with no record of where it stopped.
export async function stopWorkers(): Promise<void> {
  const workers = running;
  running = [];

  await Promise.all(
    workers.map(async (worker) => {
      try {
        await worker.close();
      } catch (error) {
        logger.warn({ err: error, queue: worker.name }, "failed to close worker");
      }
    }),
  );
}

// Test-only: drop registrations so each test file starts from a clean registry.
export function resetHandlerRegistry(): void {
  registry.clear();
}
