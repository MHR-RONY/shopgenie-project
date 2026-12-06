// Demonstrates: a reply cache whose key includes the tenant, the settings hash, the catalog version and the channel, so a settings or catalog edit makes old entries unreachable without any invalidation.
// Cached only for a first turn, so one customer's context cannot leak into another's reply. The filler-word list below is a neutral placeholder; the real list is private.
// Copied from the production source. Added: this header. References to private project docs were reworded. Not runnable on its own.

import { createHash } from "node:crypto";

import { TTL, cacheKey, redis } from "../cache/redis.js";
import { logger } from "../observability/logger.js";

const FILLER_TOKENS = new Set(["please", "plz", "ok", "hi"]);

const INVISIBLE_FORMATTING = /\p{Cf}/gu;
const LEADING_NON_WORD = /^[^\p{L}\p{N}\p{M}]+/u;
const TRAILING_NON_WORD = /[^\p{L}\p{N}\p{M}]+$/u;
const WHITESPACE_RUN = /\s+/u;

const NO_HISTORY_TURNS = 0;

export function normalizeQuestion(message: string): string {
  const kept: string[] = [];

  for (const rawToken of message
    .normalize("NFKC")
    .replace(INVISIBLE_FORMATTING, "")
    .toLowerCase()
    .split(WHITESPACE_RUN)) {
    const token = rawToken.replace(LEADING_NON_WORD, "").replace(TRAILING_NON_WORD, "");
    if (token.length === 0) continue;
    if (FILLER_TOKENS.has(token)) continue;
    kept.push(token);
  }

  return kept.join(" ");
}

export const NO_CUSTOMER_CONTEXT = "anon";

export function customerContextTag(renderedContext: string | null): string {
  if (renderedContext === null || renderedContext.trim().length === 0) {
    return NO_CUSTOMER_CONTEXT;
  }

  return createHash("sha256").update(renderedContext, "utf8").digest("hex").slice(0, 16);
}

export type ReplyCacheKeyInput = {
  tenantId: string;
  prefixHash: string;
  catalogVersion: number;
  channel: string;
  customerContextTag: string;
  normalizedQuestion: string;
};

export function replyCacheKey(input: ReplyCacheKeyInput): string {
  return cacheKey(
    input.tenantId,
    "reply",
    input.prefixHash,
    String(input.catalogVersion),
    input.channel,
    input.customerContextTag,
    createHash("sha256").update(input.normalizedQuestion, "utf8").digest("hex"),
  );
}

export type ReplyCacheLookup = {
  tenantId: string;
  prefixHash: string;
  catalogVersion: number;
  channel: string;
  customerContextTag: string;
  message: string;
  historyTurns: number;
};

export type ReplyCacheWrite = ReplyCacheLookup & {
  reply: string;
};

function cacheableKey(input: ReplyCacheLookup): string | null {
  if (input.historyTurns !== NO_HISTORY_TURNS) return null;

  const normalizedQuestion = normalizeQuestion(input.message);
  if (normalizedQuestion.length === 0) return null;

  return replyCacheKey({
    tenantId: input.tenantId,
    prefixHash: input.prefixHash,
    catalogVersion: input.catalogVersion,
    channel: input.channel,
    customerContextTag: input.customerContextTag,
    normalizedQuestion,
  });
}

export function replyCoalesceKey(input: ReplyCacheLookup): string | null {
  const key = cacheableKey(input);
  return key === null ? null : `${key}:inflight`;
}

export async function readCachedReply(input: ReplyCacheLookup): Promise<string | null> {
  const key = cacheableKey(input);
  if (key === null) return null;

  try {
    const hit = await redis.get(key);
    return typeof hit === "string" && hit.length > 0 ? hit : null;
  } catch (error) {
    logger.warn(
      { err: error, tenantId: input.tenantId, channel: input.channel },
      "reply cache read failed; answering from the model",
    );
    return null;
  }
}

export async function writeCachedReply(input: ReplyCacheWrite): Promise<void> {
  if (input.reply.trim().length === 0) return;

  const key = cacheableKey(input);
  if (key === null) return;

  try {
    await redis.set(key, input.reply, "EX", TTL.reply);
  } catch (error) {
    logger.warn(
      { err: error, tenantId: input.tenantId, channel: input.channel },
      "reply cache write failed; the next identical question will call the model",
    );
  }
}

export type ResumableReplyKeyInput = {
  tenantId: string;
  externalMessageId: string;
};

export function resumableReplyKey(input: ResumableReplyKeyInput): string {
  return cacheKey(input.tenantId, "reply-resume", input.externalMessageId);
}

export async function readResumableReply(input: ResumableReplyKeyInput): Promise<string | null> {
  try {
    const hit = await redis.get(resumableReplyKey(input));
    return typeof hit === "string" && hit.trim().length > 0 ? hit : null;
  } catch (error) {
    logger.warn(
      { err: error, tenantId: input.tenantId },
      "resumable reply read failed; this attempt will call the model",
    );
    return null;
  }
}

export async function writeResumableReply(
  input: ResumableReplyKeyInput & { reply: string },
): Promise<void> {
  if (input.reply.trim().length === 0) return;

  try {
    await redis.set(resumableReplyKey(input), input.reply, "EX", TTL.replyResume);
  } catch (error) {
    logger.warn(
      { err: error, tenantId: input.tenantId },
      "resumable reply write failed; a retry of this message will call the model again",
    );
  }
}
