# Cost and token optimization

An AI reply costs money, and a shop's bill is a function of how many replies it asks for. The goal is fewer paid calls per customer message without lowering answer quality. The design has three layers:

1. Avoid the paid call completely when something cheaper can answer.
2. When a call is needed, keep the prompt small and cache-friendly.
3. Cap, meter and charge every call, so no path can cost more than it was priced for.

This page describes the mechanism. It does not publish the prompts, the style rules or the values that tune the bot.

## The ladder

Each step is cheaper than the next, and a message stops at the first step that can answer it.

```mermaid
flowchart TD
  A["Inbound message"] --> B{"Quota and wallet<br/>allow a reply?"}
  B -- no --> B1["Canned notice, no AI call"]
  B -- yes --> C{"Inbound screening:<br/>needs a person?"}
  C -- yes --> C1["Hand off and open a ticket, no AI call"]
  C -- no --> D{"FAQ match?"}
  D -- yes --> D1["Stored answer, optional small rewrite"]
  D -- no --> E{"Reply cache hit?"}
  E -- yes --> E1["Cached reply"]
  E -- no --> F{"Same question already<br/>being computed?"}
  F -- yes --> F1["Wait for that result"]
  F -- no --> G["Retrieve, build prompt, call the provider"]
  G --> H["Moderate, cache, send, log cost"]
```

| # | Technique | What it does |
|---|---|---|
| 1 | **Gate before the call** | The wallet is checked before any AI call, and a quota unit is claimed once per message with an atomic conditional update. A queue retry does not charge twice. |
| 2 | **Screening without a model** | Safety and abuse checks are synchronous rules. A blocked message becomes a hand-off, not a model call. |
| 3 | **FAQ short-circuit** | A deterministic keyword match answers common questions with the stored answer. It declines when the message looks like a specific price or SKU question, so a stale answer is not given for a live fact. |
| 4 | **Reply cache** | Final replies are cached in Redis, only for the first turn of a thread, so one customer's context cannot reach another. The key includes the tenant, a hash of the prompt settings, the catalog version and the channel. An edit to settings or catalog changes the key, so old entries just stop matching. There is no invalidation code to get wrong. |
| 5 | **In-flight coalescing** | Identical concurrent questions share one computation through a Redis lock. Followers poll for the published result, and if Redis is down they compute directly. |
| 6 | **Resumable reply** | A generated reply is stored under the inbound message id for a few minutes. If the job crashes or the send fails and the queue retries, the retry reuses the reply instead of paying again. |
| 7 | **Prompt shape** | The system prompt is a pure function of settings: no clock, no request id, stable key order. It is ordered from least to most frequently edited, so the prefix is byte-identical between calls and the vendor's prefix cache can hit. Per-message data (retrieved products, passages) goes in the user message. |
| 8 | **Bounded retrieval** | Product lookup uses MongoDB text search plus exact SKU match, with no embedding call and a small result cap. Training passages use vector search only when the shop has a ready corpus, with a relevance floor and a character budget. |
| 9 | **Bounded history** | Older turns are dropped first. Turns and total characters are capped. |
| 10 | **A cap on every call** | Each kind of call has an explicit output cap. Models that spend part of the budget on reasoning get a floor, so a low cap cannot return an empty reply. |
| 11 | **Photo before vision** | A customer photo is resized, embedded and matched against the shop's catalog vectors. A vision model runs only when the match is not confident. The resize alone cut embedding tokens by roughly ten times in a measured example. |
| 12 | **Voice goes through text** | A voice note is transcribed, then follows the normal text path, so the FAQ step and the cache still apply. |
| 13 | **Moderation without a second call** | The reply is checked by synchronous rules. A blocked reply is not sent, and the conversation is handed to a person. |
| 14 | **Provider fallback is bounded** | Retries and fallback tiers are capped, and a failure that no retry can fix is not retried on the same vendor. See [`reliability.md`](reliability.md). |
| 15 | **Every call is metered** | One usage row per call (provider, feature, tokens, cached tokens, audio seconds, latency, cost), then a wallet charge with an idempotency key. A call with no known price gets a platform fallback charge, never a free one. |

## Why these choices

- **Why a cache key with versions instead of invalidation.** Invalidation has to find every key that a change affects. Versioning does the opposite: a change moves a number, and old keys become unreachable. It cannot miss one.
- **Why cache only the first turn.** A reply to a follow-up depends on the conversation. Sharing it across customers would risk leaking context, and the saving is small because most follow-ups are unique anyway.
- **Why text search for products and vectors for photos.** Most catalog questions are a name or a SKU, which text search answers at no model cost. Vectors are kept for the case where nothing else can match: a picture.
- **Why `null`, not `0`, for unmeasured usage.** A zero looks like a free call in a report. A `null` says "not measured", and the cost code treats the two differently.

## What I measured

- A resized image costs far fewer embedding tokens than the original, with the same match quality in the cases I checked.
- A silent failure of the vector store sends every photo to the vision model, which is much more expensive. The code logs it, and a live check after a client upgrade is part of the routine.
- The cost report shows cached tokens separately and prices them at the cached rate, so the saving from prompt caching is visible instead of assumed.
