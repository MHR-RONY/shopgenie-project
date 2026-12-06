# Reliability and failure handling

The rule behind this page: decide what happens on failure before it happens, and make that decision in one place.

## Acknowledge first, process later

A Meta webhook has a short timeout, and Meta may disable a slow endpoint. The route verifies the signature over the raw bytes, answers 200 at once, then does the work in the background. The route deliberately does not use the usual async wrapper, because forwarding a rejection to the error handler would try to send a second response.

The work then runs from a queue. This keeps the HTTP layer fast, gives retries and concurrency control for free, and means a slow AI provider cannot back up incoming requests. The trade-off is that the event exists only in the queue after the 200, so the enqueue step is kept as small as it can be.

## Two layers of de-duplication

Meta redelivers events, and queues retry. The bot must answer a customer once.

1. **Queue job id.** The id is `tenant : message : platform id`. The tenant prefix matters, because platform message ids are only unique per page, so an unprefixed id would drop tenant B's message as a duplicate of tenant A's.
2. **A database reservation.** The outbound message carries `replyToExternalId`, with a unique partial index. Only one insert can win. The reservation is released if the send fails, so a retry can resend, and it is kept when delivery is unknown, so a retry cannot send twice.

The first layer is cheap and covers recent duplicates. The second is the real guarantee and does not expire.

## Classify every failure

The worker wrapper decides retry or stop from the error type, before BullMQ sees it.

| Failure | Decision | Why |
|---|---|---|
| Missing tenant scope on the payload | Stop | The payload is frozen, so every retry fails the same way |
| Quota exceeded | Stop | The allowance will not refill in seconds, and a retry turns one honest "out of allowance" into three alerts |
| Channel authentication failed | Stop | Only the tenant can fix it, by reconnecting |
| AI provider error | Follow its own flag | The provider layer knows a 429 is worth repeating and a malformed request is not |
| Validation, not found, forbidden, conflict | Stop | Deterministic for the same payload |
| Rate limited | Retry with backoff | Backoff is the right response |
| Anything else | Retry | Unknown faults are more often transient, and the attempts ceiling bounds the damage |

A job that must not run twice gets one attempt. Broadcasts and follow-ups message customers, so retrying from the top could message someone twice. They re-enqueue themselves for the next batch instead.

## The AI provider chain

- **Bounded retries.** A transient status (timeout-like, rate limit, server error, overloaded) is retried with jittered backoff and honours `Retry-After` up to a cap. Jitter matters: without it every queued job that hit the same 429 wakes in the same millisecond.
- **A failure no retry can fix is not retried on that vendor.** An authentication failure, or a truncated reply that came from the same cause, is marked as deterministic for that vendor. The chain moves to the next tier instead.
- **A request fault stops the chain.** A 400 means our own request is wrong, so another vendor would reject it too.
- **Vendor wording never reaches a client.** Only two fixed sentences are shown. The vendor's message goes to the log, truncated, because a vendor can echo the prompt back.
- **Deadlines clear their timers.** A leaked timer per call keeps the process alive and delays shutdown.
- **Speech has no fallback.** Transcription and speech synthesis use the primary tier only.

## Fail open or fail closed

| Dependency | Behaviour | Reason |
|---|---|---|
| Redis as a cache | Fails open. Falls through to MongoDB | A cache miss is only slower |
| Redis for rate limits and quota | Fails closed. Answers 503 | An unavailable limiter must not become an open door |
| Redis for one-time codes | Fails closed | Same reason |
| Coalescing lock | Fails open. Computes directly | Losing the saving is better than losing the reply |
| Primary AI provider | Falls through the chain | Another vendor can serve the same request |
| Vector store, not configured | Training ingest stops. The bot answers from FAQs and rules | Degrade, do not guess |
| MongoDB | `/ready` answers 503 | Orchestration can pull the instance |

The cache connection has its offline queue switched off, so an outage fails fast instead of stalling every request.

## Graceful shutdown

On SIGTERM or SIGINT the process drains in order: stop accepting HTTP, stop the backup scheduler, close the workers (waiting for the job in flight), close the queues and their connections, close the config subscriber, flush buffered AI call logs, then disconnect MongoDB and Redis. A 10 second timer forces an exit if something hangs. Boot is the mirror image: connect the stores, run a bootstrap that never throws, start workers before listening, so a process that cannot start its workers fails at boot.

## Backups

A scheduled job runs `mongodump` and uploads the archive to S3. It is skipped, with a log line, when the backup credentials are missing.

## Tests for the failure paths

The suite covers the paths above, not only the happy path: signature verification (missing, malformed, wrong length, wrong digest), the failure classifier, the retry and chain rules, the coalescing lock including a Redis outage, and the rule that a quota failure is never retried.
