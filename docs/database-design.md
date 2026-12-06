# Database design

MongoDB with Mongoose 8. Models and relations only. There is no real data in this repository. The server has about 45 Mongoose models (counted by name). This page shows the ones that explain the design. Staff accounts (`StaffUser`) are a separate collection from shop users (`User`) and are not tenant-scoped.

```mermaid
erDiagram
  TENANT ||--o{ USER : has_team
  TENANT ||--o{ PRODUCT : owns
  TENANT ||--o{ CUSTOMER : serves
  TENANT ||--o{ CONVERSATION : hosts
  TENANT ||--|| BOT_SETTINGS : configures
  TENANT ||--o{ TRAINING_SOURCE : feeds
  TENANT ||--|| WALLET : pays_from
  TENANT ||--o| SUBSCRIPTION : has
  SUBSCRIPTION }o--|| PLAN : on
  CUSTOMER ||--o{ CONVERSATION : opens
  CONVERSATION ||--o{ MESSAGE : contains
  CUSTOMER ||--o{ ORDER : places
  ORDER }o--o{ PRODUCT : snapshots
  WALLET ||--o{ LEDGER_ENTRY : records
  MESSAGE ||--o{ AI_CALL_LOG : costs
  TENANT ||--o{ USAGE_COUNTER : metered_by

  CONVERSATION {
    string tenantId
    string channel
    string status
    date lastMessageAt
    date flaggedAt "partial index"
  }
  MESSAGE {
    string tenantId
    string externalId "per platform"
    string replyToExternalId "unique partial index"
    date quotaChargedAt "claimed once"
  }
  PRODUCT {
    string tenantId
    string sku "unique per tenant, partial"
    date deletedAt "soft delete"
  }
  LEDGER_ENTRY {
    string tenantId
    string idempotencyKey "unique"
    number amountMicro
  }
  AI_CALL_LOG {
    string tenantId
    string provider
    string feature
    number inputTokens "null when unmeasured"
    number cachedInputTokens "subset of input"
    number costMicroUsd
  }
```

## Rules that shape the schemas

- **Every tenant document has an immutable `tenantId`.** The Mongoose plugin adds it when a schema forgot, and it adds a `{ tenantId, createdAt }` index. There is no stand-alone `tenantId` index, because every compound index starts with it.
- **Compound indexes lead with `tenantId`.** For example, a conversation index of `{ tenantId, status, lastMessageAt }` serves the hot path of every inbound message.
- **Unique partial indexes give per-tenant uniqueness.** A product SKU is unique only where the SKU is a string and the product is not deleted, so empty SKUs and soft-deleted rows never collide.
- **A reply is reserved by a unique partial index.** `replyToExternalId` on the outbound message makes "answer this message once" a database guarantee, not an application check.
- **Quota is claimed with a timestamp.** `quotaChargedAt` is set with one conditional update, so a queue retry never charges twice.
- **Wallet writes carry an idempotency key**, unique per charge, so a retried charge cannot post twice.
- **Small partial indexes serve hot subsets.** Queued and running jobs, scheduled broadcasts and flagged conversations each have their own.
- **One TTL index** removes finished job records after 30 days. Running jobs have no finish date, so they are never swept.
- **Unknown stays unknown.** Usage fields are `null` when a vendor did not report them. They are never coerced to `0`, because a zero would read as a free call in the cost reports.
- **Secrets are encrypted at rest.** Channel credentials use AES-256-GCM with a version prefix, so the key can be rotated. They are `select: false`, and the API returns masked previews only.

## Query habits

- `lean()` and `select()` on reads that do not need documents.
- Independent reads run in `Promise.all`.
- Counters (quota, wallet, unread counts, stock) use atomic `$inc`, never read, change and save.
- Batch inserts use `ordered: false`, so one bad row does not abort the batch.
- A query plan test reads `explain()` and fails if an important query turns into a collection scan. See [`engineering/performance-and-scale.md`](engineering/performance-and-scale.md).
