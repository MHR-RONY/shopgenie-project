// Demonstrates: the one sanctioned way to add a job. Tenant scope is required by the type, job IDs are prefixed by tenant so de-duplication cannot collide across shops, and bulk adds are atomic.
// Copied from the production source. Added: this header. References to private project docs were reworded. Not runnable on its own.

// The only sanctioned way to add a job: generic over queue name so a missing
// tenantId on the payload is a compile error rather than a review catch.

import { createHash } from "node:crypto";

import { logger } from "../observability/logger.js";
import {
  QUEUE_NAMES,
  assertTenantScoped,
  type CommentEventJob,
  type InboundMessageJob,
  type JobPayloadFor,
  type QueueName,
} from "./job.types.js";
import { getQueue } from "./queues.js";

export interface EnqueueOptions {
  delayMs?: number;

  // Lower runs first. Leave unset for FIFO.
  priority?: number;

  // Also BullMQ's dedupe key: adding a job with an id already present is a no-op.
  // Build it with tenantJobId() so it cannot collide across tenants.
  jobId?: string;

  attempts?: number;

  deduplicationId?: string;
}

export interface JobRef {
  id: string;
  queue: QueueName;
}

function jobIdSegment(value: string | number): string {
  return String(value).replaceAll(":", "_");
}

// Tenant prefix is load-bearing: platform message ids are only unique per page,
// so an unprefixed key would drop tenant B's message as a duplicate of tenant A's.
export function tenantJobId(
  tenantId: string,
  prefix: string,
  ...parts: (string | number)[]
): string {
  return [
    jobIdSegment(tenantId),
    jobIdSegment(prefix),
    parts.map(jobIdSegment).join("-"),
  ].join(":");
}

// Redis failures are rethrown, not swallowed: a lost enqueue means the work never
// happens. Webhook callers catch it themselves so they can still return 200 to Meta.
export async function enqueue<K extends QueueName>(
  name: K,
  payload: JobPayloadFor<K>,
  options: EnqueueOptions = {},
): Promise<JobRef> {
  // Payloads can arrive from untyped code (JSON body, dynamic import); never
  // assume the compiler saw this one.
  assertTenantScoped(payload);

  const job = await getQueue(name).add(name, payload, {
    ...(options.delayMs !== undefined ? { delay: options.delayMs } : {}),
    ...(options.priority !== undefined ? { priority: options.priority } : {}),
    ...(options.jobId !== undefined ? { jobId: options.jobId } : {}),
    ...(options.attempts !== undefined ? { attempts: options.attempts } : {}),
    ...(options.deduplicationId !== undefined
      ? { deduplication: { id: options.deduplicationId } }
      : {}),
  });

  const id = job.id ?? "unknown";
  logger.debug({ tenantId: payload.tenantId, queue: name, jobId: id }, "job enqueued");
  return { id, queue: name };
}

// Deduped on the platform message id so Meta's redelivery of a slow 200 does not
// make the bot answer twice. Only lasts as long as removeOnComplete.age in queues.ts.
export async function enqueueInboundMessage(payload: InboundMessageJob): Promise<JobRef> {
  return enqueue(QUEUE_NAMES.inboundMessage, payload, {
    jobId: tenantJobId(payload.tenantId, "msg", payload.externalMessageId),
  });
}

export function commentEventFingerprint(payload: CommentEventJob): string {
  return createHash("sha1")
    .update([payload.verb, payload.createdTime, payload.message ?? ""].join("\u0000"))
    .digest("hex")
    .slice(0, 12);
}

export function commentEventJobId(payload: CommentEventJob): string {
  return tenantJobId(
    payload.tenantId,
    "cmt",
    payload.externalCommentId,
    commentEventFingerprint(payload),
  );
}

export async function enqueueCommentEvent(payload: CommentEventJob): Promise<JobRef> {
  return enqueue(QUEUE_NAMES.commentEvent, payload, { jobId: commentEventJobId(payload) });
}

// For worker fan-out. addBulk is atomic per call, so a partial failure never leaves
// half the batch queued.
export async function enqueueBulk<K extends QueueName>(
  name: K,
  jobs: { payload: JobPayloadFor<K>; options?: EnqueueOptions }[],
): Promise<JobRef[]> {
  if (jobs.length === 0) return [];

  for (const job of jobs) assertTenantScoped(job.payload);

  const added = await getQueue(name).addBulk(
    jobs.map(({ payload, options = {} }) => ({
      name,
      data: payload,
      opts: {
        ...(options.delayMs !== undefined ? { delay: options.delayMs } : {}),
        ...(options.priority !== undefined ? { priority: options.priority } : {}),
        ...(options.jobId !== undefined ? { jobId: options.jobId } : {}),
        ...(options.attempts !== undefined ? { attempts: options.attempts } : {}),
        ...(options.deduplicationId !== undefined
          ? { deduplication: { id: options.deduplicationId } }
          : {}),
      },
    })),
  );

  return added.map((job) => ({ id: job.id ?? "unknown", queue: name }));
}
