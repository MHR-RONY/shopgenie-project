// Demonstrates: a typed API client that never sends a tenant ID, mirrors the server's error codes in a union, and exposes retryable and auth helpers on the error.
// Copied from the production source. Added: this header.

// Never send a tenantId from the client — the server derives tenant scope from the session cookie.
// Every request includes credentials so that cookie rides along.

export const API_BASE = "/api";

// Mirrors the backend's custom error classes.
export type ApiErrorCode =
  | "VALIDATION_ERROR"
  | "UNAUTHENTICATED"
  | "FORBIDDEN"
  // 403 awaiting staff approval, not an auth failure: show the waiting screen, never bounce to login.
  | "ACCOUNT_PENDING"
  | "PLAN_FEATURE_REQUIRED"
  | "NOT_FOUND"
  | "TENANT_NOT_FOUND"
  | "QUOTA_EXCEEDED"
  // 402 the workspace's AI balance is spent: send them to recharge, not to next month.
  | "INSUFFICIENT_BALANCE"
  | "CHANNEL_AUTH_ERROR"
  | "AI_PROVIDER_ERROR"
  | "RATE_LIMITED"
  | "CONFLICT"
  | "SERVER_ERROR"
  | "NETWORK_ERROR";

// Hand-mirrors the server's `ACTIVATION_STATES`; `src` and `server/src` share no package.
export type ActivationState = "awaiting_review" | "rejected" | "never_submitted";

export type ActivationInfo = {
  state: ActivationState;
  rejectionReason: string | null;
};

export type RequiredPlan = {
  key: string;
  name: string;
};

export type PlanFeatureRequirement = {
  key: string;
  label: string;
  requiredPlan: RequiredPlan | null;
};

export class ApiError extends Error {
  readonly code: ApiErrorCode;
  readonly status: number;
  readonly fields?: Record<string, string>;
  readonly requestId?: string;
  // Set only on ACCOUNT_PENDING; the waiting screen cannot pick a branch without it.
  readonly activation?: ActivationInfo;
  readonly planFeature?: PlanFeatureRequirement;

  constructor(args: {
    code: ApiErrorCode;
    status: number;
    message: string;
    fields?: Record<string, string>;
    requestId?: string;
    activation?: ActivationInfo;
    planFeature?: PlanFeatureRequirement;
  }) {
    super(args.message);
    this.name = "ApiError";
    this.code = args.code;
    this.status = args.status;
    this.fields = args.fields;
    this.requestId = args.requestId;
    this.activation = args.activation;
    this.planFeature = args.planFeature;
  }

  get isRetryable(): boolean {
    return (
      this.code === "NETWORK_ERROR" || this.code === "SERVER_ERROR" || this.code === "RATE_LIMITED"
    );
  }

  get isAuthError(): boolean {
    return this.code === "UNAUTHENTICATED";
  }
}

const STATUS_TO_CODE: Record<number, ApiErrorCode> = {
  400: "VALIDATION_ERROR",
  401: "UNAUTHENTICATED",
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  409: "CONFLICT",
  422: "VALIDATION_ERROR",
  429: "RATE_LIMITED",
};

type ErrorBody = {
  error?: { code?: string; message?: string; fields?: Record<string, string> };
  requestId?: string;
  activation?: { state?: string; rejectionReason?: string | null };
  planFeature?: {
    key?: string;
    label?: string;
    requiredPlan?: { key?: string; name?: string } | null;
  };
};

const ACTIVATION_STATES: readonly ActivationState[] = [
  "awaiting_review",
  "rejected",
  "never_submitted",
];

// Unknown state from an older/newer server falls back to `awaiting_review`, never to an action.
function parseActivation(raw: ErrorBody["activation"]): ActivationInfo | undefined {
  if (!raw) return undefined;
  const state = ACTIVATION_STATES.find((known) => known === raw.state) ?? "awaiting_review";
  return { state, rejectionReason: raw.rejectionReason ?? null };
}

function parsePlanFeature(raw: ErrorBody["planFeature"]): PlanFeatureRequirement | undefined {
  if (!raw || typeof raw.key !== "string") return undefined;
  const plan = raw.requiredPlan;
  const requiredPlan =
    plan && typeof plan.key === "string" && typeof plan.name === "string"
      ? { key: plan.key, name: plan.name }
      : null;
  return { key: raw.key, label: raw.label ?? raw.key, requiredPlan };
}

function resolveUrl(path: string, query?: QueryParams): string {
  const base = path.startsWith("/") ? path : `${API_BASE}/${path}`;
  const origin = import.meta.env.VITE_API_ORIGIN ?? "";
  const search = query ? buildSearch(query) : "";
  return `${origin}${base}${search}`;
}

export type QueryParams = Record<
  string,
  string | number | boolean | null | undefined | Array<string | number>
>;

// Empty values are dropped so URLs stay cache-friendly.
export function buildSearch(params: QueryParams): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue;
    if (Array.isArray(value)) {
      for (const item of value) search.append(key, String(item));
    } else {
      search.set(key, String(value));
    }
  }
  const qs = search.toString();
  return qs ? `?${qs}` : "";
}

export type RequestOptions = {
  method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  query?: QueryParams;
  body?: unknown;
  signal?: AbortSignal;
  // Sent as-is for file uploads; no JSON content-type header.
  formData?: FormData;
  timeoutMs?: number;
};

const TIMEOUT_MESSAGE =
  "The server did not answer in time. It may have finished the work anyway, so reload before trying again.";

function withDeadline(
  timeoutMs: number | undefined,
  caller: AbortSignal | undefined,
): { signal: AbortSignal | undefined; timedOut: () => boolean } {
  if (timeoutMs === undefined) return { signal: caller, timedOut: () => false };

  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = caller ? AbortSignal.any([caller, deadline]) : deadline;
  return { signal, timedOut: () => deadline.aborted };
}

export async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { method = "GET", query, body, signal, formData, timeoutMs } = options;
  const deadline = withDeadline(timeoutMs, signal);

  const headers: Record<string, string> = { Accept: "application/json" };
  let payload: BodyInit | undefined;

  if (formData) {
    payload = formData;
  } else if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }

  let response: Response;
  try {
    response = await fetch(resolveUrl(path, query), {
      method,
      headers,
      body: payload,
      signal: deadline.signal,
      credentials: "include",
    });
  } catch (cause) {
    if (deadline.timedOut()) {
      throw new ApiError({ code: "NETWORK_ERROR", status: 0, message: TIMEOUT_MESSAGE });
    }
    // Propagate aborts unwrapped so React Query reads them as cancellation, not error.
    if (cause instanceof DOMException && cause.name === "AbortError") throw cause;
    throw new ApiError({
      code: "NETWORK_ERROR",
      status: 0,
      message: "Could not reach the server. Check your connection and try again.",
    });
  }

  if (response.status === 204) return undefined as T;

  const isJson = response.headers.get("content-type")?.includes("application/json") ?? false;

  if (!response.ok) {
    let parsed: ErrorBody = {};
    if (isJson) {
      try {
        parsed = (await response.json()) as ErrorBody;
      } catch {
        // Malformed error body — fall back to the status mapping below.
      }
    }
    throw new ApiError({
      code:
        (parsed.error?.code as ApiErrorCode) ?? STATUS_TO_CODE[response.status] ?? "SERVER_ERROR",
      status: response.status,
      message: parsed.error?.message ?? defaultMessage(response.status),
      fields: parsed.error?.fields,
      requestId: parsed.requestId ?? response.headers.get("x-request-id") ?? undefined,
      activation: parseActivation(parsed.activation),
      planFeature: parsePlanFeature(parsed.planFeature),
    });
  }

  if (!isJson) return undefined as T;
  return (await response.json()) as T;
}

function defaultMessage(status: number): string {
  switch (status) {
    case 401:
      return "Your session expired. Please sign in again.";
    case 403:
      return "You do not have access to this.";
    case 404:
      return "Not found.";
    case 429:
      return "Too many requests. Please slow down and try again.";
    default:
      return status >= 500
        ? "Something went wrong on our end."
        : "That request could not be completed.";
  }
}

export const api = {
  get: <T>(path: string, query?: QueryParams, signal?: AbortSignal) =>
    request<T>(path, { method: "GET", query, signal }),
  post: <T>(path: string, body?: unknown, options?: Pick<RequestOptions, "timeoutMs" | "signal">) =>
    request<T>(path, { method: "POST", body, ...options }),
  patch: <T>(path: string, body?: unknown) => request<T>(path, { method: "PATCH", body }),
  put: <T>(path: string, body?: unknown) => request<T>(path, { method: "PUT", body }),
  del: <T>(path: string, body?: unknown) => request<T>(path, { method: "DELETE", body }),
  upload: <T>(path: string, formData: FormData) => request<T>(path, { method: "POST", formData }),
};
