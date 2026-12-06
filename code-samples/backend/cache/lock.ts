// Demonstrates: in-flight coalescing. Identical concurrent work shares one computation through a Redis lock, followers poll for the result, and a Redis outage falls back to computing directly.
// Copied from the production source. Added: this header. References to private project docs were reworded. Not runnable on its own.

import { randomUUID } from "node:crypto";

import { logger } from "../observability/logger.js";
import { redis } from "./redis.js";

const POLL_INTERVAL_MS = 75;
const LOCK_TTL_HEADROOM_FACTOR = 4;
const MIN_LOCK_TTL_MS = 5_000;
const MAX_LOCK_TTL_MS = 30_000;

export const DEFAULT_COALESCE_MAX_WAIT_MS = 3_000;

const RELEASE_ONLY_IF_TOKEN_MATCHES =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

export type CoalescedResult<T> = { value: T; source: "computed" | "awaited" };

type LockAttempt = "acquired" | "held-by-another" | "unavailable";

export function lockTtlMsFor(maxWaitMs: number): number {
  const withHeadroom = Math.ceil(maxWaitMs * LOCK_TTL_HEADROOM_FACTOR);
  return Math.min(Math.max(withHeadroom, MIN_LOCK_TTL_MS), MAX_LOCK_TTL_MS);
}

function lockKeyFor(resultKey: string): string {
  return `${resultKey}:lock`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function attemptLock(
  lockKey: string,
  token: string,
  lockTtlMs: number,
): Promise<LockAttempt> {
  try {
    const outcome = await redis.set(lockKey, token, "PX", lockTtlMs, "NX");
    return outcome === "OK" ? "acquired" : "held-by-another";
  } catch (error) {
    logger.warn({ err: error, key: lockKey }, "coalescing lock unreachable; computing directly");
    return "unavailable";
  }
}

async function releaseLock(lockKey: string, token: string): Promise<void> {
  try {
    await redis.eval(RELEASE_ONLY_IF_TOKEN_MATCHES, 1, lockKey, token);
  } catch (error) {
    logger.warn({ err: error, key: lockKey }, "coalescing lock release failed; it will expire");
  }
}

async function publishResult<T>(key: string, value: T, ttlSeconds: number): Promise<void> {
  try {
    await redis.set(key, JSON.stringify(value), "EX", ttlSeconds);
  } catch (error) {
    logger.warn({ err: error, key }, "coalesced result write failed; followers will recompute");
  }
}

async function computeAndPublish<T>(
  key: string,
  ttlSeconds: number,
  compute: () => Promise<T>,
  shouldPublish: (value: T) => boolean,
): Promise<T> {
  const value = await compute();
  if (shouldPublish(value)) await publishResult(key, value, ttlSeconds);
  return value;
}

async function readResult<T>(key: string): Promise<{ value: T } | null> {
  try {
    const raw = await redis.get(key);
    if (raw === null) return null;
    return { value: JSON.parse(raw) as T };
  } catch (error) {
    logger.warn({ err: error, key }, "coalesced result read failed; treating as not yet arrived");
    return null;
  }
}

async function awaitResult<T>(key: string, maxWaitMs: number): Promise<{ value: T } | null> {
  const deadline = Date.now() + maxWaitMs;

  for (;;) {
    const arrived = await readResult<T>(key);
    if (arrived) return arrived;

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return null;

    await sleep(Math.min(POLL_INTERVAL_MS, remainingMs));
  }
}

export async function withCoalescedResult<T>(input: {
  key: string;
  ttlSeconds: number;
  maxWaitMs: number;
  compute: () => Promise<T>;
  shouldPublish?: (value: T) => boolean;
}): Promise<CoalescedResult<T>> {
  const { key, ttlSeconds, maxWaitMs, compute } = input;
  const shouldPublish = input.shouldPublish ?? (() => true);
  const lockKey = lockKeyFor(key);
  const token = randomUUID();

  const attempt = await attemptLock(lockKey, token, lockTtlMsFor(maxWaitMs));

  if (attempt === "unavailable") {
    return { value: await compute(), source: "computed" };
  }

  if (attempt === "held-by-another") {
    const arrived = await awaitResult<T>(key, maxWaitMs);
    if (arrived) return { value: arrived.value, source: "awaited" };
    return {
      value: await computeAndPublish(key, ttlSeconds, compute, shouldPublish),
      source: "computed",
    };
  }

  try {
    return {
      value: await computeAndPublish(key, ttlSeconds, compute, shouldPublish),
      source: "computed",
    };
  } finally {
    await releaseLock(lockKey, token);
  }
}
