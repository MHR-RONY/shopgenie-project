// Demonstrates: one queue per kind of work with its own retention, backoff, attempts and concurrency. Customer-visible sends get one attempt so a retry can never message someone twice.
// Copied from the production source. Added: this header. References to private project docs were reworded. Not runnable on its own.

// One queue per kind of work, not per tenant: isolation comes from tenantId on the
// payload plus tenantPlugin's query guards, not from separate Redis keys.
// Created lazily so importing this module never opens a socket.

import { Queue, type DefaultJobOptions, type JobsOptions } from "bullmq";

import { logger } from "../observability/logger.js";
import { getQueueConnection, QUEUE_PREFIX } from "./connection.js";
import { QUEUE_NAMES, type QueueName } from "./job.types.js";

// Completed jobs are trimmed hard because BullMQ keeps the full payload in Redis;
// failures live longer for the admin logs page, still bounded.
const RETENTION: DefaultJobOptions = {
  removeOnComplete: { age: 60 * 60, count: 200 },
  removeOnFail: { age: 24 * 60 * 60, count: 1_000 },
};

export const PRODUCT_INDEX_ATTEMPTS = 6;

export const PRODUCT_INDEX_BACKOFF_MS = 30_000;

// `attempts` is only a ceiling: classifyFailure still decides per failure, so a
// quota or auth failure stops on the first attempt regardless of these numbers.
const DEFAULT_JOB_OPTIONS: Record<QueueName, JobsOptions> = {
  // AI retries are capped at 2; a 2s start keeps a provider blip invisible to a
  // customer waiting in the chat window.
  "inbound-message": {
    ...RETENTION,
    attempts: 3,
    backoff: { type: "exponential", delay: 2_000 },
  },

  // Idempotent per row via onDuplicate, so a retry is safe. Longer backoff because
  // the usual cause is Mongo pressure.
  "product-import": {
    ...RETENTION,
    attempts: 2,
    backoff: { type: "exponential", delay: 10_000 },
  },

  "site-scrape": {
    ...RETENTION,
    attempts: 2,
    backoff: { type: "exponential", delay: 15_000 },
  },

  // One attempt only: retrying from the top would message the first batch twice,
  // which is customer-visible and unrecoverable. The worker re-enqueues itself with
  // resumeAfterRecipientId once a batch is confirmed.
  "broadcast-send": {
    ...RETENTION,
    attempts: 1,
  },

  "training-ingest": {
    ...RETENTION,
    attempts: 3,
    backoff: { type: "exponential", delay: 5_000 },
  },

  "comment-event": {
    ...RETENTION,
    attempts: 3,
    backoff: { type: "exponential", delay: 2_000 },
  },

  // One attempt, like broadcast-send and for the same reason: the send is customer-visible, so
  // a retry from the top could message someone twice. Quiet hours re-enqueue a fresh job with a
  // new delay rather than consuming an attempt, and the Mongo status re-check is what makes
  // that safe.
  "followup-send": {
    ...RETENTION,
    attempts: 1,
  },

  "product-index": {
    ...RETENTION,
    attempts: PRODUCT_INDEX_ATTEMPTS,
    backoff: { type: "exponential", delay: PRODUCT_INDEX_BACKOFF_MS },
  },
};

// How many jobs of each kind one worker process handles at once.
export const CONCURRENCY: Record<QueueName, number> = {
  // Highest: a customer is waiting, and most of the time is spent idle on
  // provider and Graph API round-trips.
  "inbound-message": 10,
  "product-import": 2,
  // Lowest: outbound HTTP to tenant sites, and politeness matters.
  "site-scrape": 1,
  "broadcast-send": 2,
  "training-ingest": 3,
  "comment-event": 5,
  // Low: a due follow-up is not urgent to the second, and each one costs a Graph call.
  "followup-send": 3,
  "product-index": 4,
};

const queues = new Map<QueueName, Queue>();

export function getQueue<K extends QueueName>(name: K): Queue {
  const existing = queues.get(name);
  if (existing) return existing;

  const queue = new Queue(name, {
    connection: getQueueConnection(),
    prefix: QUEUE_PREFIX,
    defaultJobOptions: DEFAULT_JOB_OPTIONS[name],
  });

  // Without this, a producer-side fault surfaces as an unhandled 'error' event and
  // takes the API process down.
  queue.on("error", (error: Error) => {
    logger.error({ err: error, queue: name }, "queue error");
  });

  queues.set(name, queue);
  return queue;
}

// Job counts per queue, for the admin queue-depth view.
export async function queueDepths(): Promise<
  Record<QueueName, { waiting: number; active: number; delayed: number; failed: number }>
> {
  const names = Object.values(QUEUE_NAMES);
  const entries = await Promise.all(
    names.map(async (name) => {
      const counts = await getQueue(name).getJobCounts("waiting", "active", "delayed", "failed");
      return [
        name,
        {
          waiting: counts.waiting ?? 0,
          active: counts.active ?? 0,
          delayed: counts.delayed ?? 0,
          failed: counts.failed ?? 0,
        },
      ] as const;
    }),
  );

  return Object.fromEntries(entries) as Record<
    QueueName,
    { waiting: number; active: number; delayed: number; failed: number }
  >;
}

// Call during shutdown, before closeQueueConnections().
export async function closeQueues(): Promise<void> {
  const open = [...queues.values()];
  queues.clear();
  await Promise.all(
    open.map(async (queue) => {
      try {
        await queue.close();
      } catch (error) {
        logger.warn({ err: error, queue: queue.name }, "failed to close queue");
      }
    }),
  );
}
