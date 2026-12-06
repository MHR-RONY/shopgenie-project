# Performance and scale

## Indexes

- Compound indexes lead with `tenantId`. There are 44 of them written that way, and the tenant plugin adds a default `{ tenantId, createdAt }`.
- Partial indexes serve hot subsets: queued and running jobs only, scheduled broadcasts only, flagged conversations only.
- Unique partial indexes give per-tenant uniqueness and idempotency (product SKU, outbound reply, wallet charge).
- One TTL index cleans up finished job records.
- Text indexes serve catalog and customer search.

## The `$ne: null` bug, and the test that keeps it dead

A navigation badge counted flagged conversations with `{ flaggedAt: { $ne: null } }`. That filter cannot use a partial index, because `$ne: null` does not imply that the value is a date. The result was a full scan across every tenant's conversations on each admin page load.

The fix is one shared constant, `{ flaggedAt: { $type: "date" } }`, which the partial index can serve. Two tests protect it. They run `explain()` against an in-memory MongoDB and assert that the winning plan is an index scan. One of them also includes a control case that proves `$ne: null` produces a collection scan, so the test would fail if the planner ever changed its mind in the other direction.

This is the habit I keep: a performance property that matters gets a test, not a comment.

## Query shape

- `lean()` is used about 360 times and `select()` is used widely, so reads return plain objects with only the needed fields.
- Independent reads use `Promise.all`.
- Counters use atomic `$inc`, which removes read-modify-write races (quota, wallet, unread counts, stock).
- Batch writes use `insertMany({ ordered: false })`.
- Admin payment lists avoid `$lookup` in favour of two small reads.
- Every list sort ends in `_id`, so a page boundary never repeats or skips a row.
- Page sizes are capped in the shared pagination schema, so a client cannot ask for everything.

## Redis rules

- A read-through helper wraps cached reads. Any Redis fault falls through to MongoDB.
- Keys are namespaced by tenant (`sg:t:<tenant>:...`) or marked global.
- TTLs are set by the kind of data: configuration in minutes, near-static catalogs in an hour, reporting in a few minutes, replies in minutes.
- Invalidate on write. The code never waits for a TTL to fix a config change.
- Tenant invalidation uses `SCAN` in batches. `KEYS` is never used on a shared instance.
- Version counters (catalog version, training version) make old keys unreachable without scanning anything.
- A pub/sub channel tells every replica when platform AI settings change, and each replica reloads on reconnect.

## Queues

One queue per kind of work, not per tenant. Isolation comes from the tenant id on the payload and the query guards, not from separate Redis keys.

| Queue | Why it is shaped this way |
|---|---|
| Inbound message | Highest concurrency, because a customer is waiting and most of the time is spent idle on provider and Graph API round trips |
| Comment events | Medium concurrency |
| Training ingest | Low concurrency |
| Product indexing | More attempts and a longer backoff than the other queues, to ride out a slow vector store |
| Broadcast and follow-up | One attempt each and low concurrency, because the send is customer-visible |
| Site scrape | Concurrency of one, because outbound requests to shop websites should be polite |

Completed jobs are trimmed hard, because BullMQ keeps the full payload in Redis. Failed jobs live for a day so the admin log page can show them, still bounded. An admin view reads queue depths.

## Images and imports

- Photo lookup resizes to a small longest edge, converts to a compact JPEG, and skips the work when the image is already small enough.
- Every fetch has a timeout and a size cap, for media, audio, CSV files and fetched pages.
- Embedding calls are batched by count and by total characters.

## Frontend

- TanStack Start with server rendering, and scroll restoration.
- Query hooks keep the previous data on lists (`placeholderData`), so paging does not flash empty.
- One typed API client, one query-key file, and one folder of per-domain query modules.
- Memoisation is used on list and chart components, not everywhere.

## Reading the scale limits honestly

The design assumes many small tenants. Queues are shared, so one tenant's broadcast can delay another's, which is why broadcasts run at low concurrency. The tenant opt-out is used for the staff views that read across shops, and those aggregate over all tenants by design. There is no load test in the repository yet, so I do not publish throughput figures.
