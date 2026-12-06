// Demonstrates: shared TanStack Query hooks and defaults on top of the typed client.
// Copied from the production source. Added: this header.

/**
 * Shared React Query wrappers.
 *
 * Every route uses these instead of calling useQuery directly, so retry policy,
 * auth handling, and error toasts behave the same everywhere.
 */

import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type QueryKey,
  type UseInfiniteQueryOptions,
  type UseMutationOptions,
  type UseQueryOptions,
} from "@tanstack/react-query";
import { toast } from "sonner";

import { ApiError, api, type QueryParams } from "./http";

/** Poll intervals from FRONTEND_ANALYSIS.md §6, in ms. */
export const POLL = {
  /** Job progress: CSV import, site scrape, crawl. */
  job: 2_000,
  /** Inbox and nav badges when SSE is unavailable. */
  live: 10_000,
  /** Ticket threads and work queues. */
  queue: 15_000,
  /** Log tails and webhook feeds. */
  tail: 8_000,
  /** Broadcast send progress. */
  sending: 5_000,
  /**
   * Rollups and KPI strips that sit above a polled list.
   *
   * Slower than `queue` on purpose: these are counts over the same rows the list is already
   * re-reading, and they are the expensive aggregations. Matched to `STALE.reporting` so a tick
   * cannot fire against data the cache still considers fresh.
   */
  reporting: 60_000,
} as const;

/** Reporting views tolerate stale data; lists should feel fresh. */
export const STALE = {
  realtime: 0,
  list: 15_000,
  reporting: 60_000,
  /** Plans, scope catalogs — effectively static within a session. */
  static: 10 * 60_000,
} as const;

type QueryExtras<T> = Omit<UseQueryOptions<T, ApiError, T, QueryKey>, "queryKey" | "queryFn">;

/**
 * GET a path into a query key. Aborts in flight when the component unmounts or
 * the key changes, so fast filter typing does not pile up requests.
 */
export function useApiQuery<T>(
  key: QueryKey,
  path: string,
  params?: QueryParams,
  options?: QueryExtras<T>,
) {
  return useQuery<T, ApiError, T, QueryKey>({
    queryKey: key,
    queryFn: ({ signal }) => api.get<T>(path, params, signal),
    ...options,
  });
}

export type CursorPage = { nextCursor: string | null };

type InfiniteExtras<T extends CursorPage> = Omit<
  UseInfiniteQueryOptions<T, ApiError, InfiniteData<T>, QueryKey, string | null>,
  "queryKey" | "queryFn" | "initialPageParam" | "getNextPageParam"
>;

export function useApiInfiniteQuery<T extends CursorPage>(
  key: QueryKey,
  path: string,
  params?: QueryParams,
  options?: InfiniteExtras<T>,
) {
  return useInfiniteQuery<T, ApiError, InfiniteData<T>, QueryKey, string | null>({
    queryKey: key,
    queryFn: ({ pageParam, signal }) =>
      api.get<T>(path, { ...params, ...(pageParam ? { cursor: pageParam } : {}) }, signal),
    initialPageParam: null,
    getNextPageParam: (last) => last.nextCursor,
    ...options,
  });
}

type MutationExtras<TData, TVars> = Omit<
  UseMutationOptions<TData, ApiError, TVars>,
  "mutationFn"
> & {
  /** Query keys to invalidate on success. */
  invalidates?: QueryKey[];
  /** Toast shown on success. Omit for silent mutations. */
  successMessage?: string | ((data: TData, vars: TVars) => string);
  /** Set false to suppress the default error toast (e.g. inline form errors). */
  toastErrors?: boolean;
};

/**
 * Wrap a write with the app's shared conventions: invalidate on success, toast
 * the outcome, and surface field errors to the caller rather than swallowing them.
 */
export function useApiMutation<TData, TVars = void>(
  mutationFn: (vars: TVars) => Promise<TData>,
  options: MutationExtras<TData, TVars> = {},
) {
  const queryClient = useQueryClient();
  const { invalidates, successMessage, toastErrors = true, onSuccess, onError, ...rest } = options;

  return useMutation<TData, ApiError, TVars>({
    mutationFn,
    onSuccess: (data, vars, onMutateResult, context) => {
      if (invalidates?.length) {
        for (const key of invalidates) void queryClient.invalidateQueries({ queryKey: key });
      }
      if (successMessage) {
        toast.success(
          typeof successMessage === "function" ? successMessage(data, vars) : successMessage,
        );
      }
      onSuccess?.(data, vars, onMutateResult, context);
    },
    onError: (error, vars, onMutateResult, context) => {
      // Validation errors belong next to the offending field, not in a toast.
      if (toastErrors && error.code !== "VALIDATION_ERROR") {
        toast.error(error.message);
      }
      onError?.(error, vars, onMutateResult, context);
    },
    ...rest,
  });
}

/** Build the QueryClient defaults. Used by router.tsx for both SSR and client. */
export function queryClientConfig() {
  return {
    defaultOptions: {
      queries: {
        staleTime: STALE.list,
        gcTime: 5 * 60_000,
        /*
         * On, so coming back to the tab shows current data.
         *
         * This was off, and it is most of why the admin panel felt frozen: with polling on only
         * a handful of queues, every other view kept whatever it had loaded until the operator
         * hit reload — a payment approved in one tab stayed pending in another indefinitely.
         *
         * The cost is bounded by `staleTime`: a focus event refetches only queries already past
         * theirs, so flicking between tabs does not re-request anything fresh. Reporting rollups
         * sit at `STALE.reporting` for exactly that reason.
         */
        refetchOnWindowFocus: true,
        retry: (failureCount: number, error: unknown) => {
          // Never retry a 4xx — the request is wrong, not unlucky.
          if (error instanceof ApiError && !error.isRetryable) return false;
          return failureCount < 2;
        },
        retryDelay: (attempt: number) => Math.min(1000 * 2 ** attempt, 8_000),
      },
      mutations: {
        retry: false,
      },
    },
  };
}
