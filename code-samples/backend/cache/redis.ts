// Demonstrates: Redis as a cache, not a database. A read-through helper that falls through to the database on any fault, tenant-namespaced keys, fail-fast connection settings and batched key invalidation without KEYS.
// Copied from the production source. Added: this header. References to private project docs were reworded. Not runnable on its own.

/**
 * Redis client and cache helpers.
 *
 * a project rule: "Redis is a cache, not a database. MongoDB is the source of
 * truth. Invalidate Redis immediately on any config update — never wait for TTL."
 *
 * Two consequences shape this module:
 *  - Every key is tenant-prefixed, so an invalidation can drop one tenant's
 *    entries without touching anyone else's, and a key collision cannot serve
 *    tenant A's data to tenant B.
 *  - A cache read that fails must not fail the request. Redis being down should
 *    degrade to hitting Mongo, not return a 500.
 */

import { Redis } from "ioredis";

import { env } from "../config/env.js";
import { logger } from "../observability/logger.js";

/**
 * Reconnect backoff: exponential, capped, and never gives up.
 *
 * This replaces ioredis's default (`Math.min(times * 50, 2000)`, linear) with an
 * explicit curve, because the auth limiters now fail closed (`auth/rateLimit.ts`)
 * — refusing sign-in when the counter cannot be read. Reconnect latency is
 * therefore user-visible, so it is stated here rather than inherited.
 *
 * The first retry is deliberately fast: most faults are a restart or a dropped
 * socket, and being back inside ~50ms keeps a blip from spanning more than a
 * request or two.
 *
 * "Bounded" means the *delay* is capped, not the number of attempts — this
 * always returns a number and never `null`. Returning `null` stops ioredis
 * reconnecting for the life of the process, which under fail-closed limiters
 * would convert a transient outage into a permanent sign-in outage that only a
 * restart could clear. Giving up is strictly worse than retrying slowly.
 */
function retryStrategy(times: number): number {
  const RETRY_BASE_MS = 50;
  const RETRY_CAP_MS = 2_000;
  return Math.min(RETRY_BASE_MS * 2 ** (times - 1), RETRY_CAP_MS);
}

export const redis = new Redis(env.REDIS_URL, {
  maxRetriesPerRequest: 3,
  enableReadyCheck: true,
  retryStrategy,
  /*
   * Kept `false`, and reviewed against the limiters' new fail-closed posture.
   *
   * It looks wrong there at first: a command issued while the socket is down
   * rejects immediately, so a login can be refused during a blip that a queued
   * command would have survived. It stays because this client is *shared* — the
   * cache, sessions and queue publishing all use it. Enabling the offline queue
   * to soften the limiter path would make every `cached()` miss during an outage
   * wait out the reconnect budget before falling through to Mongo, turning an
   * instant, correct degradation into an app-wide latency collapse. Refusing one
   * login fast is a much smaller cost than stalling every request.
   *
   * It also bounds the blast radius: no unbounded queue growth, which matters
   * most under exactly the login flood the fail-closed limiter exists to stop.
   * Blip resilience is bought with `retryStrategy` above instead.
   */
  enableOfflineQueue: false,
  lazyConnect: true,
});

redis.on("error", (error: Error) => {
  // Logged at warn: the app is designed to run degraded without Redis.
  logger.warn({ err: error }, "redis error");
});

redis.on("ready", () => logger.info("redis ready"));

export async function connectRedis(): Promise<void> {
  if (redis.status === "ready" || redis.status === "connecting") return;
  await redis.connect();
}

export async function disconnectRedis(): Promise<void> {
  if (redis.status === "end") return;
  await redis.quit();
}

/** Cache TTLs in seconds, by the kind of thing being cached. */
export const TTL = {
  /** Bot settings, tenant config — read on every inbound message. */
  config: 15 * 60,
  /** Plan catalog and other near-static platform data. */
  catalog: 60 * 60,
  /** Comment → product mappings (a project rule). */
  productMap: 30 * 60,
  /** Computed reporting rollups. */
  reporting: 5 * 60,
  /** Resolved AI reply for an identical question (per tenant). */
  reply: 10 * 60,
  /** One inbound message's generated reply, so a retry does not pay for it twice. */
  replyResume: 5 * 60,
  faqIndex: 15 * 60,
  catalogQuery: 2 * 60,
} as const;

/**
 * Build a namespaced key. Tenant-scoped by default; pass `null` only for
 * genuinely global data (the plan catalog, platform settings).
 */
export function cacheKey(tenantId: string | null, ...parts: (string | number)[]): string {
  const scope = tenantId ? `t:${tenantId}` : "global";
  return `sg:${scope}:${parts.join(":")}`;
}

/**
 * Read-through cache.
 *
 * On any Redis fault this falls through to `load()` — a cache is an
 * optimization, and its failure must never surface to a tenant.
 */
export async function cached<T>(
  key: string,
  ttlSeconds: number,
  load: () => Promise<T>,
): Promise<T> {
  try {
    const hit = await redis.get(key);
    if (hit !== null) return JSON.parse(hit) as T;
  } catch (error) {
    logger.warn({ err: error, key }, "cache read failed; falling through to source");
  }

  const value = await load();

  try {
    await redis.set(key, JSON.stringify(value), "EX", ttlSeconds);
  } catch (error) {
    logger.warn({ err: error, key }, "cache write failed");
  }

  return value;
}

/** Drop specific keys. Safe to call with keys that do not exist. */
export async function invalidate(...keys: string[]): Promise<void> {
  if (keys.length === 0) return;
  try {
    await redis.del(...keys);
  } catch (error) {
    // A failed invalidation is more serious than a failed read: stale config can
    // keep answering with an old prompt or an old quota. Logged at error so it
    // surfaces, but not thrown — the write it follows already succeeded.
    logger.error({ err: error, keys }, "cache invalidation failed; entries may be stale until TTL");
  }
}

/**
 * Drop every key for one tenant.
 *
 * Uses SCAN rather than KEYS — KEYS blocks the Redis event loop, which on a
 * shared instance means blocking every tenant.
 */
export async function invalidateTenant(tenantId: string): Promise<void> {
  const pattern = `sg:t:${tenantId}:*`;
  try {
    const stream = redis.scanStream({ match: pattern, count: 200 });
    const batch: string[] = [];

    for await (const keys of stream) {
      batch.push(...(keys as string[]));
      if (batch.length >= 500) {
        await redis.del(...batch.splice(0, batch.length));
      }
    }
    if (batch.length > 0) await redis.del(...batch);
  } catch (error) {
    logger.error({ err: error, tenantId }, "tenant cache invalidation failed");
  }
}

export function catalogVersionKey(tenantId: string): string {
  return cacheKey(tenantId, "catalog", "ver");
}

export async function catalogVersion(tenantId: string): Promise<number> {
  try {
    const raw = await redis.get(catalogVersionKey(tenantId));
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : 0;
  } catch (error) {
    logger.warn({ err: error, tenantId }, "catalog version read failed; treating as 0");
    return 0;
  }
}

export async function bumpCatalogVersion(tenantId: string): Promise<void> {
  try {
    await redis.incr(catalogVersionKey(tenantId));
  } catch (error) {
    logger.error(
      { err: error, tenantId },
      "catalog version bump failed; cached catalog answers may be stale until TTL",
    );
  }
}
