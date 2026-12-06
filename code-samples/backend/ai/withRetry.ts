// Demonstrates: bounded retries with jittered backoff, honouring Retry-After, never retrying a deterministic failure on the same vendor, vendor wording kept out of client messages, and a fallback chain.
// Copied from the production source. Added: this header. References to private project docs were reworded. Not runnable on its own.

// Retrying a malformed request is the failure this file exists to prevent: a 400 means our own
// body is wrong, so `AIProviderError.retryable` carries that decision out of here.

import { AIProviderError, isAppError } from "../errors/index.js";
import { logger } from "../observability/logger.js";
import { DEFAULT_TIMEOUT_MS } from "./provider.types.js";

// Transient shapes only: 408/425 timeout-like, 429, 5xx, 529 Anthropic overloaded. 400/401/403/
// 404/413/422 are faults in our request or config that an identical retry cannot fix.
const RETRYABLE_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504, 529]);

export function isRetryableStatus(status: number): boolean {
  return RETRYABLE_STATUSES.has(status);
}

const AUTH_STATUSES = new Set([401, 403]);

export function isAuthStatus(status: number): boolean {
  return AUTH_STATUSES.has(status);
}

// The only two sentences a client sees. `toBody()` publishes `message` verbatim, and a vendor's
// error body can carry key fragments, account ids or another tenant's rate-limit detail — so
// vendor wording goes in `context`, which `toBody()` omits.
const TRANSIENT_MESSAGE =
  "The AI provider is temporarily unavailable. Please try again in a moment.";

const REJECTED_MESSAGE =
  "The AI provider rejected this request. Check the workspace's AI provider and model settings.";

export function providerMessage(retryable: boolean): string {
  return retryable ? TRANSIENT_MESSAGE : REJECTED_MESSAGE;
}

// `AbortError` is deliberately absent: a caller-initiated cancel is indistinguishable from a
// timeout by name, so `providerPostJson` surfaces timeouts explicitly instead.
const RETRYABLE_ERROR_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EPIPE",
  "EAI_AGAIN",
  "ENOTFOUND",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
]);

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function statusOf(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const status = (error as { status?: unknown }).status;
  return typeof status === "number" ? status : undefined;
}

// An already-wrapped error passes through so a provider that classified a failure precisely is
// not second-guessed here.
export function toProviderError(provider: string, error: unknown): AIProviderError {
  if (error instanceof AIProviderError) return error;

  // An AppError is already classified and non-retryable; keeping the vendor slug as its
  // message would misattribute the cause.
  if (isAppError(error)) {
    return new AIProviderError(provider, error.message, false, { cause: error });
  }

  const status = statusOf(error);
  const code = errorCodeOf(error);

  const retryable =
    status !== undefined
      ? isRetryableStatus(status)
      : code !== undefined
        ? RETRYABLE_ERROR_CODES.has(code)
        : // An unrecognised throw is most often a transport hiccup rather than a
          // bad request, so one more attempt is the better default.
          true;

  return new AIProviderError(provider, providerMessage(retryable), retryable, {
    cause: error,
    // Log-only, and truncated: the OpenAI SDK's `APIError.message` embeds the response body,
    // which can echo the customer's prompt back.
    context: {
      providerStatus: status,
      providerCode: code,
      providerDetail: truncate(error instanceof Error ? error.message : String(error), 200),
      ...(status !== undefined && isAuthStatus(status)
        ? { [DETERMINISTIC_FOR_PROVIDER]: true }
        : {}),
    },
  });
}

// A distinct class so a timeout is classified by type rather than by string-matching a message.
class ProviderTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`Timed out after ${timeoutMs}ms`);
    this.name = "ProviderTimeoutError";
  }
}

// Hand-rolled rather than `AbortSignal.any` so the timer is always cleared: a leaked 30s timer
// per call keeps the event loop alive and delays worker shutdown.
function withDeadline(timeoutMs: number, external?: AbortSignal) {
  const controller = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const onExternalAbort = () => controller.abort();
  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener("abort", onExternalAbort, { once: true });
  }

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      external?.removeEventListener("abort", onExternalAbort);
    },
  };
}

export type ProviderFetchInit = {
  provider: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
  timeoutMs?: number;
  signal?: AbortSignal;
};

// Only the `openai` SDK is installed, so Claude, OpenRouter and Grok go over raw fetch here.
export async function providerPostJson<T>(init: ProviderFetchInit): Promise<T> {
  const timeoutMs = init.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadline = withDeadline(timeoutMs, init.signal);

  let response: Response;
  try {
    response = await fetch(init.url, {
      method: "POST",
      headers: { "content-type": "application/json", ...init.headers },
      body: JSON.stringify(init.body),
      signal: deadline.signal,
    });
  } catch (error) {
    if (deadline.didTimeout()) {
      throw toProviderError(init.provider, new ProviderTimeoutError(timeoutMs));
    }
    throw toProviderError(init.provider, error);
  } finally {
    deadline.cleanup();
  }

  if (!response.ok) {
    const retryable = isRetryableStatus(response.status);
    const retryAfterMs =
      response.status === 429
        ? parseRetryAfterMs(response.headers.get("retry-after"))
        : undefined;
    // For the log only — never `message`, which `toBody()` publishes to the caller.
    const detail = await safeErrorMessage(response);
    throw new AIProviderError(init.provider, providerMessage(retryable), retryable, {
      context: {
        providerStatus: response.status,
        ...(retryAfterMs === undefined ? {} : { [RETRY_AFTER_MS]: retryAfterMs }),
        ...(detail ? { providerDetail: detail } : {}),
        ...(isAuthStatus(response.status) ? { [DETERMINISTIC_FOR_PROVIDER]: true } : {}),
      },
    });
  }

  try {
    return (await response.json()) as T;
  } catch (error) {
    // A 200 we cannot parse is usually a truncated stream — worth one more try.
    throw new AIProviderError(init.provider, providerMessage(true), true, {
      cause: error,
      context: { providerDetail: "Response body was not valid JSON." },
    });
  }
}

// Best-effort, and callers must put the result in `context`, never `message`. Truncated because
// a vendor echoing the request back would otherwise put the customer's prompt in the logs, and
// the logger cannot redact one opaque string.
async function safeErrorMessage(response: Response): Promise<string | undefined> {
  try {
    const text = await response.text();
    if (!text) return undefined;
    try {
      const parsed: unknown = JSON.parse(text);
      const message = extractMessage(parsed);
      if (message) return truncate(message);
    } catch {
      // Not JSON — fall through to the raw text.
    }
    return truncate(text);
  } catch {
    return undefined;
  }
}

function extractMessage(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;

  if (typeof record["message"] === "string") return record["message"];
  if (typeof record["detail"] === "string") return record["detail"];

  const nested = record["error"];
  if (typeof nested === "string") return nested;
  if (typeof nested === "object" && nested !== null) {
    const nestedMessage = (nested as Record<string, unknown>)["message"];
    if (typeof nestedMessage === "string") return nestedMessage;
  }
  return undefined;
}

function truncate(text: string, max = 300): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed.length > max ? `${collapsed.slice(0, max)}…` : collapsed;
}

export const RETRY_AFTER_MS = "retryAfterMs";

export const RETRY_AFTER_CAP_MS = 3_000;

export function parseRetryAfterMs(
  header: string | null | undefined,
  now: number = Date.now(),
): number | undefined {
  const value = header?.trim();
  if (!value) return undefined;

  if (/^\d+(\.\d+)?$/.test(value)) return Math.round(Number(value) * 1000);
  if (!/[a-z]/i.test(value)) return undefined;

  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

export function retryAfterMsOf(error: AIProviderError): number | undefined {
  const value = error.context?.[RETRY_AFTER_MS];
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export const DETERMINISTIC_FOR_PROVIDER = "deterministicForProvider";

export function isDeterministicForProvider(error: AIProviderError): boolean {
  return error.context?.[DETERMINISTIC_FOR_PROVIDER] === true;
}

// the project's "max 2 retries" means three attempts against one provider.
export const MAX_RETRIES = 2;

export const BASE_BACKOFF_MS = 500;

export type RetryOptions = {
  // Counts retries *after* the first attempt, not total attempts.
  retries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  retryAfterCapMs?: number;
  // Goes to the logs, so it must never carry the message body or any other PII.
  context?: { tenantId?: string | null; operation?: string };
  // A test seam, so the backoff does not really sleep.
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
};

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

// Jittered: without it every queued job that hit the same 429 wakes on the same millisecond
// and rate-limits the tenant all over again.
function backoffFor(attempt: number, base: number, max: number): number {
  const ceiling = Math.min(max, base * 2 ** attempt);
  return Math.round(ceiling / 2 + Math.random() * (ceiling / 2));
}

export async function withRetry<T>(
  provider: string,
  operation: () => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const retries = options.retries ?? MAX_RETRIES;
  const baseDelayMs = options.baseDelayMs ?? BASE_BACKOFF_MS;
  const maxDelayMs = options.maxDelayMs ?? 8_000;
  const retryAfterCapMs = options.retryAfterCapMs ?? RETRY_AFTER_CAP_MS;
  const sleep = options.sleep ?? defaultSleep;

  let lastError: AIProviderError | undefined;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (options.signal?.aborted) {
      throw new AIProviderError(provider, "Request was cancelled before completing.", false, {
        context: { ...options.context, attempt },
      });
    }

    try {
      return await operation();
    } catch (error) {
      const wrapped = toProviderError(provider, error);
      lastError = wrapped;

      const attemptsLeft = attempt < retries && !isDeterministicForProvider(wrapped);
      if (!wrapped.retryable || !attemptsLeft) {
        logger.warn(
          {
            ...options.context,
            provider,
            attempt: attempt + 1,
            retryable: wrapped.retryable,
            err: { message: wrapped.message, ...wrapped.context },
          },
          wrapped.retryable
            ? "AI provider call failed after all retries"
            : "AI provider call failed with a non-retryable error",
        );
        throw wrapped;
      }

      const retryAfterMs = retryAfterMsOf(wrapped);
      const delay =
        retryAfterMs === undefined
          ? backoffFor(attempt, baseDelayMs, maxDelayMs)
          : Math.min(retryAfterMs, retryAfterCapMs);
      logger.warn(
        {
          ...options.context,
          provider,
          attempt: attempt + 1,
          delayMs: delay,
          // `message` is the generic client-facing sentence, so the vendor's own reason has to
          // come from `context` or the retry is undiagnosable.
          err: { message: wrapped.message, ...wrapped.context },
        },
        "AI provider call failed, retrying",
      );
      await sleep(delay);
    }
  }

  /* c8 ignore next 3 -- unreachable: the loop either returns or throws. */
  throw (
    lastError ??
    new AIProviderError(provider, "The AI provider could not complete this request.", true)
  );
}

export type NamedProvider = { readonly slug: string };

export type ChainAttempt<P extends NamedProvider> = {
  provider: P;
  retry?: RetryOptions;
};

export type RunChainOptions<P extends NamedProvider, T> = {
  attempts: readonly ChainAttempt<P>[];
  call: (provider: P) => Promise<T>;
  context?: RetryOptions["context"];
  onFallback?: (previousError: AIProviderError, next: P) => void;
};

function distinctTiers<P extends NamedProvider>(
  attempts: readonly ChainAttempt<P>[],
): ChainAttempt<P>[] {
  const tiers: ChainAttempt<P>[] = [];
  const seen = new Set<string>();

  for (const attempt of attempts) {
    if (seen.has(attempt.provider.slug)) continue;
    seen.add(attempt.provider.slug);
    tiers.push(attempt);
  }

  return tiers;
}

export async function runChain<P extends NamedProvider, T>(
  options: RunChainOptions<P, T>,
): Promise<T> {
  const { attempts, call, context, onFallback } = options;
  const tiers = distinctTiers(attempts);

  if (tiers.length === 0) {
    throw new AIProviderError("none", providerMessage(false), false, {
      context: { ...context, chainReason: "no_provider_in_chain" },
    });
  }

  const tried: string[] = [];
  let firstError: AIProviderError | undefined;
  let lastError: AIProviderError | undefined;

  for (const tier of tiers) {
    const slug = tier.provider.slug;

    if (lastError !== undefined) {
      logger.warn(
        { ...context, provider: tried[tried.length - 1], fallbackProvider: slug, chain: tried },
        "AI provider tier exhausted, trying the next tier in the chain",
      );
      onFallback?.(lastError, tier.provider);
    }

    tried.push(slug);

    try {
      return await withRetry(slug, () => call(tier.provider), tier.retry);
    } catch (error) {
      const wrapped = toProviderError(slug, error);
      firstError ??= wrapped;
      lastError = wrapped;
      if (!wrapped.retryable && !isDeterministicForProvider(wrapped)) break;
    }
  }

  const failure =
    lastError ?? new AIProviderError(tried[0] ?? "none", providerMessage(true), true);

  if (tried.length === 1) throw failure;

  throw new AIProviderError(
    tried[tried.length - 1] ?? failure.provider,
    providerMessage(failure.retryable),
    failure.retryable,
    {
      cause: firstError ?? failure,
      context: {
        ...context,
        primaryProvider: tried[0],
        fallbackProvider: tried[tried.length - 1],
        chain: tried,
        ...(failure.context ?? {}),
      },
    },
  );
}

export type RunWithFallbackOptions<P extends NamedProvider, T> = {
  primary: P;
  fallback?: P | null;
  call: (provider: P) => Promise<T>;
  retry?: RetryOptions;
  fallbackRetry?: RetryOptions;
  onFallback?: (primaryError: AIProviderError, fallback: P) => void;
};

export async function runWithFallback<P extends NamedProvider, T>(
  options: RunWithFallbackOptions<P, T>,
): Promise<T> {
  const { primary, fallback, call, retry, fallbackRetry, onFallback } = options;

  const attempts: ChainAttempt<P>[] = [
    retry === undefined ? { provider: primary } : { provider: primary, retry },
  ];

  if (fallback) {
    const tierRetry = fallbackRetry ?? retry;
    attempts.push(tierRetry === undefined ? { provider: fallback } : { provider: fallback, retry: tierRetry });
  }

  return runChain({
    attempts,
    call,
    ...(retry?.context === undefined ? {} : { context: retry.context }),
    ...(onFallback === undefined ? {} : { onFallback }),
  });
}
