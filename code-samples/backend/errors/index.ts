// Demonstrates: a typed error hierarchy with codes, status, an operational flag, client-safe fields and log-only context.
// Copied from the production source. Added: this header. References to private project docs were reworded. Not runnable on its own.

/**
 * Custom error classes.
 *
 * the project rules "throw these, don't throw raw strings or generic Error".
 *
 * The `code` values here are the contract the frontend already parses — see
 * `ApiErrorCode` in `src/lib/api/http.ts`. Adding a code here without adding it
 * there means the client falls back to a generic status mapping and loses the
 * specific message, so the two unions must stay in step.
 */

/**
 * Machine-readable codes. Mirrors `ApiErrorCode` on the client.
 *
 * A runtime tuple rather than a bare type union, so a test can actually
 * enumerate it and compare against the client's union. As a type-only
 * declaration the coupling described above was unenforceable — the comment was
 * the only thing holding it together.
 *
 * The client union additionally carries `NETWORK_ERROR`, which it synthesizes
 * when fetch itself fails. The server never sends that one, so it is
 * deliberately absent here.
 */
export const ERROR_CODES = [
  "VALIDATION_ERROR",
  "UNAUTHENTICATED",
  "FORBIDDEN",
  "ACCOUNT_PENDING",
  "PLAN_FEATURE_REQUIRED",
  "NOT_FOUND",
  "TENANT_NOT_FOUND",
  "QUOTA_EXCEEDED",
  "INSUFFICIENT_BALANCE",
  "CHANNEL_AUTH_ERROR",
  "AI_PROVIDER_ERROR",
  "RATE_LIMITED",
  "CONFLICT",
  "SERVER_ERROR",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

/**
 * Base class for every error we throw deliberately.
 *
 * `isOperational` separates "expected failure, tell the user" from "bug or
 * infrastructure fault". The error middleware logs the latter at `error` level
 * with a stack; the former at `warn` without one, so a tenant fat-fingering a
 * form does not read like an outage.
 */
export abstract class AppError extends Error {
  abstract readonly code: ErrorCode;
  abstract readonly status: number;
  readonly isOperational: boolean = true;

  /** Field-level messages for form display, keyed by field path. */
  readonly fields?: Record<string, string>;

  /**
   * Context for the log line only — never serialized to the response body.
   * Safe to put ids and counts here; never tokens, secrets, or message bodies.
   */
  readonly context?: Record<string, unknown>;

  constructor(
    message: string,
    options: {
      fields?: Record<string, string>;
      context?: Record<string, unknown>;
      cause?: unknown;
    } = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = new.target.name;
    if (options.fields) this.fields = options.fields;
    if (options.context) this.context = options.context;
    Error.captureStackTrace?.(this, new.target);
  }

  /** The response body. Deliberately excludes `context` and the stack. */
  toBody(requestId?: string): {
    error: { code: ErrorCode; message: string; fields?: Record<string, string> };
    requestId?: string;
  } {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.fields ? { fields: this.fields } : {}),
      },
      ...(requestId ? { requestId } : {}),
    };
  }
}

/** 400 — request body, params or query failed validation. */
export class ValidationError extends AppError {
  readonly code = "VALIDATION_ERROR" as const;
  readonly status = 400;
}

/** 401 — no session, or the session expired. */
export class UnauthenticatedError extends AppError {
  readonly code = "UNAUTHENTICATED" as const;
  readonly status = 401;

  constructor(
    message = "Your session expired. Please sign in again.",
    options?: ConstructorParameters<typeof AppError>[1],
  ) {
    super(message, options);
  }
}

/**
 * 403 — authenticated but not allowed.
 *
 * Also the correct answer for a cross-tenant access attempt on a resource the
 * caller could otherwise reach. Do not use 404 to hide it: the tenant filter
 * should mean the row is genuinely not found (which throws NotFoundError),
 * and reserving 403 for real authorization failures keeps the audit log honest.
 */
export class ForbiddenError extends AppError {
  readonly code = "FORBIDDEN" as const;
  readonly status = 403;

  constructor(
    message = "You do not have access to this.",
    options?: ConstructorParameters<typeof AppError>[1],
  ) {
    super(message, options);
  }
}

/**
 * Which stage of activation a blocked tenant is sitting at.
 *
 * Drives which of the three waiting-screen states the client renders, so it is
 * part of the response body rather than the log: `context` is never serialized.
 *
 * `never_submitted` covers free-plan and `trialing` signups, which create no
 * payment row at all and so can never appear in the staff payment queue. Those
 * accounts are opened by `POST /api/admin/customers/:customerId/activate`
 * instead — without that path they would stay blocked forever.
 */
export const ACTIVATION_STATES = ["awaiting_review", "rejected", "never_submitted"] as const;

export type ActivationState = (typeof ACTIVATION_STATES)[number];

/**
 * What a blocked tenant reads, per state.
 *
 * Written here rather than assembled at the call site so the sentence cannot vary
 * between routes, and so the body stays useful even if the client's own branch
 * never renders — a rejected tenant told "waiting for approval" would keep
 * waiting for something that already happened. The staff reason travels
 * separately in `activation.rejectionReason`; interpolating it here would put
 * staff wording inside a field the client also renders on its own.
 *
 * `satisfies` so adding a state to the tuple fails the build here instead of
 * silently falling back to a generic sentence.
 */
const ACTIVATION_MESSAGES = {
  awaiting_review:
    "Your payment is being verified. We will open your account as soon as it clears.",
  rejected: "Your payment could not be verified. Submit your payment details again to continue.",
  never_submitted: "Your account is waiting for approval by our team.",
} satisfies Record<ActivationState, string>;

/**
 * 403 — the workspace exists and the session is valid, but no staff member has
 * approved the account yet. `Tenant.activatedAt === null`.
 *
 * Deliberately its own code rather than `FORBIDDEN` or a 401. The client's
 * `ApiError.isAuthError` is `code === "UNAUTHENTICATED"` only, so reusing either
 * would bounce a waiting tenant to the login screen — where signing in again
 * changes nothing, because the block is not about credentials. A distinct code
 * is what lets the client render a waiting screen that explains the actual state.
 *
 * Keyed on first activation, not on subscription status. `submitManualPayment`
 * sets `pending_verification` on *every* submission, so gating on that status
 * would lock out an established tenant each time they paid for a new month —
 * `resolveEntitlement` calls exactly that a "self-inflicted outage" and grants
 * such tenants `grace` on purpose. `activatedAt` also closes a hole status alone
 * leaves open: after a rejection, `statusAfterRejection` sees signup's
 * `periodEnd = now + 14d` and returns `active`, so a rejected fraudulent signup
 * would otherwise walk straight in.
 */
export class AccountPendingError extends AppError {
  readonly code = "ACCOUNT_PENDING" as const;
  readonly status = 403;

  constructor(
    /** Which waiting-screen state to show. */
    readonly state: ActivationState = "awaiting_review",
    /**
     * Staff's reason for refusing the payment, shown verbatim to the tenant so
     * they know what to fix before resubmitting. Null unless `state` is
     * `rejected`. This is the tenant-facing `rejectionReason`, never the
     * internal `reviewNote`.
     */
    readonly rejectionReason: string | null = null,
    // Derived from `state`, which is already bound: parameter defaults evaluate
    // left to right. Passing a message explicitly still overrides it.
    message = ACTIVATION_MESSAGES[state],
    options?: ConstructorParameters<typeof AppError>[1],
  ) {
    super(message, options);
  }

  /**
   * Adds `activation` to the body. The base `toBody` carries only code, message
   * and fields, and `context` is log-only by design — so a serialized field is
   * the only way the waiting screen learns which state it is in.
   */
  override toBody(requestId?: string): ReturnType<AppError["toBody"]> & {
    activation: { state: ActivationState; rejectionReason: string | null };
  } {
    return {
      ...super.toBody(requestId),
      activation: { state: this.state, rejectionReason: this.rejectionReason },
    };
  }
}

/** 404 — the resource does not exist within the caller's tenant scope. */
export class NotFoundError extends AppError {
  readonly code = "NOT_FOUND" as const;
  readonly status = 404;

  constructor(
    resource = "Resource",
    options?: ConstructorParameters<typeof AppError>[1],
    message = `${resource} not found.`,
  ) {
    super(message, options);
  }
}

/**
 * 404 — no tenant resolved for the request.
 *
 * Distinct from NotFoundError because it means the *scope* itself is missing:
 * an inbound webhook whose page/phone id maps to no tenant, or a session
 * pointing at a deleted workspace. Named in the project rules.
 */
export class TenantNotFoundError extends AppError {
  readonly code = "TENANT_NOT_FOUND" as const;
  readonly status = 404;

  constructor(
    message = "No workspace matches this request.",
    options?: ConstructorParameters<typeof AppError>[1],
  ) {
    super(message, options);
  }
}

/**
 * 402-ish, surfaced as 403 — the tenant is out of plan quota.
 *
 * a project rule: this must be thrown *before* any AI call. Carries the meter
 * so the client can name the exhausted resource instead of guessing.
 */
export class QuotaExceededError extends AppError {
  readonly code = "QUOTA_EXCEEDED" as const;
  readonly status = 403;

  constructor(
    readonly meter:
      | "aiReplies"
      | "conversations"
      | "products"
      | "teamMembers"
      | "channels"
      | "broadcasts",
    message = "You have used up this month's allowance.",
    options?: ConstructorParameters<typeof AppError>[1],
  ) {
    super(message, options);
  }
}

/**
 * 402 — the workspace's AI balance cannot cover this call.
 *
 * Distinct from `QuotaExceededError`: a quota refusal means "wait for next month", a balance
 * refusal means "recharge". Telling a tenant to wait when the fix is a bKash transfer sends
 * them to the wrong screen, so these never share a code.
 */
export class InsufficientBalanceError extends AppError {
  readonly code = "INSUFFICIENT_BALANCE" as const;
  readonly status = 402;

  constructor(
    readonly shortfallPoisha: number,
    message = "Your balance is not enough for this. Recharge to continue.",
    options?: ConstructorParameters<typeof AppError>[1],
  ) {
    super(message, options);
  }
}

/**
 * 502 — a channel rejected our credentials (expired page token, revoked
 * permission, WhatsApp number deregistered). Named in the project rules.
 *
 * Operational: the fix is the tenant reconnecting, not a code change.
 */
export class ChannelAuthError extends AppError {
  readonly code = "CHANNEL_AUTH_ERROR" as const;
  readonly status = 502;

  constructor(
    readonly channel: string,
    message = "This channel needs to be reconnected.",
    options?: ConstructorParameters<typeof AppError>[1],
  ) {
    super(message, options);
  }
}

/**
 * 502 — an AI provider failed after retries and any configured fallback.
 * Named in the project rules.
 *
 * `retryable` tells the queue whether to re-enqueue: a rate limit or timeout is
 * worth another attempt, a malformed-request rejection is not.
 */
export class AIProviderError extends AppError {
  readonly code = "AI_PROVIDER_ERROR" as const;
  readonly status = 502;
  override readonly isOperational = false;

  constructor(
    readonly provider: string,
    message = "The AI provider could not complete this request.",
    readonly retryable = true,
    options?: ConstructorParameters<typeof AppError>[1],
  ) {
    super(message, options);
  }
}

/**
 * 429 — too many requests. `retryAfterSeconds` populates the Retry-After header.
 *
 * `status` is annotated `number` rather than left as the literal `429` so
 * `RateLimitCheckUnavailableError` below can narrow to 503. Without the
 * annotation TypeScript infers the literal type and rejects the override
 * (TS2416), and the alternative — a sibling class extending `AppError`
 * directly — would not be caught by `errorHandler`'s `instanceof
 * RateLimitedError` check and would silently lose its Retry-After header.
 */
export class RateLimitedError extends AppError {
  readonly code = "RATE_LIMITED" as const;
  readonly status: number = 429;

  constructor(
    readonly retryAfterSeconds = 60,
    message = "Too many requests. Please slow down and try again.",
    options?: ConstructorParameters<typeof AppError>[1],
  ) {
    super(message, options);
  }
}

/**
 * 503 — the rate limit could not be *evaluated*, so the request is refused
 * rather than waved through.
 *
 * Thrown only by the auth limiter store when Redis is unreachable (see
 * `auth/rateLimit.ts`). It deliberately reuses the `RATE_LIMITED` code instead
 * of introducing a fourth 5xx code:
 *
 *  - The distinction the client acts on is already carried correctly. `RATE_LIMITED`
 *    is in `ApiError.isRetryable` (`src/lib/api/http.ts:86`), which is exactly right
 *    here — a store fault is transient and retrying may well succeed.
 *  - The status is what separates the two cases for anything that inspects it: 429
 *    means "you exceeded your budget", 503 means "we could not check your budget".
 *    The message says so in words, so nobody is told they hit a limit they did not.
 *  - `isOperational` is false because this is an infrastructure fault, not a user
 *    error: `errorHandler` then logs it at error level with a stack, alongside the
 *    store's own log line which carries the underlying Redis error.
 */
export class RateLimitCheckUnavailableError extends RateLimitedError {
  override readonly status = 503;
  override readonly isOperational = false;

  constructor(retryAfterSeconds = 30, options?: ConstructorParameters<typeof AppError>[1]) {
    super(
      retryAfterSeconds,
      "We could not verify your sign-in rate limit just now. Please try again in a moment.",
      options,
    );
  }
}

export class ConflictError extends AppError {
  readonly code = "CONFLICT" as const;
  readonly status = 409;
}

// Never carries detail to the client: the generic text goes out, the real cause goes to the log.
export class InternalError extends AppError {
  readonly code = "SERVER_ERROR" as const;
  readonly status = 500;
  override readonly isOperational = false;

  constructor(
    message = "Something went wrong on our end.",
    options?: ConstructorParameters<typeof AppError>[1],
  ) {
    super(message, options);
  }
}

// Reuses SERVER_ERROR rather than a new code: the client has no distinct branch and already treats it
// as retryable. `retryable` here is for our own loop.
export class MailSendError extends InternalError {
  constructor(
    readonly retryable = true,
    message = "We could not send that email just now. Please try again in a moment.",
    options?: ConstructorParameters<typeof AppError>[1],
  ) {
    super(message, options);
  }
}

// Not expected to reach a response: notifications sit beside a surface that already worked, so callers
// catch and log rather than failing the triggering request. Carries the channel so the log names it.
export class NotificationDeliveryError extends InternalError {
  constructor(
    readonly channel: string,
    readonly retryable = true,
    message = "That notification could not be delivered.",
    options?: ConstructorParameters<typeof AppError>[1],
  ) {
    super(message, options);
  }
}

export function isAppError(error: unknown): error is AppError {
  return error instanceof AppError;
}

export class PlanFeatureRequiredError extends AppError {
  readonly code = "PLAN_FEATURE_REQUIRED" as const;
  readonly status = 403;

  constructor(
    readonly feature: { key: string; label: string },
    readonly requiredPlan: { key: string; name: string } | null = null,
    message = requiredPlan
      ? `${feature.label} is not part of your current plan. Upgrade to ${requiredPlan.name} to use it.`
      : `${feature.label} is not part of your current plan.`,
    options?: ConstructorParameters<typeof AppError>[1],
  ) {
    super(message, options);
  }

  override toBody(requestId?: string): ReturnType<AppError["toBody"]> & {
    planFeature: {
      key: string;
      label: string;
      requiredPlan: { key: string; name: string } | null;
    };
  } {
    return {
      ...super.toBody(requestId),
      planFeature: {
        key: this.feature.key,
        label: this.feature.label,
        requiredPlan: this.requiredPlan,
      },
    };
  }
}

export class CommentScopeMissingError extends ChannelAuthError {
  constructor(options?: ConstructorParameters<typeof AppError>[1]) {
    super(
      "facebook",
      "Facebook has not granted this Page the comment permissions. Reconnect the Page to approve them.",
      options,
    );
  }
}

export class CommentModerationRoleError extends ForbiddenError {
  constructor(
    readonly action: string,
    options?: ConstructorParameters<typeof AppError>[1],
  ) {
    super(
      "Your Facebook role on this Page cannot moderate comments. Ask a Page admin to give your Facebook account the Moderate task, then try again. Reconnecting the Page will not change this.",
      options,
    );
  }
}

export class CommentPermissionUnconfirmedError extends ForbiddenError {
  constructor(
    readonly action: string,
    options?: ConstructorParameters<typeof AppError>[1],
  ) {
    super(
      "Facebook refused this as a permission problem, and we cannot tell whether the Page needs reconnecting or your Facebook role lacks the Moderate task. Check that your Facebook account can moderate this Page, then reconnect it.",
      options,
    );
  }
}

export class CommentGoneError extends NotFoundError {
  constructor(options?: ConstructorParameters<typeof AppError>[1]) {
    super(
      "Comment",
      options,
      "This comment no longer exists on Facebook. We have updated your inbox.",
    );
  }
}

export class NotImplementedError extends InternalError {
  constructor(
    readonly capability: string,
    message = "That action is not available yet.",
    options?: ConstructorParameters<typeof AppError>[1],
  ) {
    super(message, {
      ...options,
      context: { ...options?.context, capability, reason: "not_implemented" },
    });
  }
}
