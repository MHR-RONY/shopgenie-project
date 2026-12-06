# Architecture

ShopGenie is a multi-tenant SaaS. A shop connects a Messenger page, an Instagram account or a WhatsApp Business number, and a bot answers its customers from that shop's own catalog and training data. Shop owners use a web dashboard. Platform staff use an admin console.

The system is one Express API (TypeScript, strict) plus a pool of queue workers, backed by MongoDB, Redis and Qdrant. The frontend is a separate TanStack Start app.

## System overview

```mermaid
flowchart LR
  subgraph Channels
    M["Messenger, Instagram,<br/>WhatsApp Cloud API"]
    TG["Telegram<br/>staff approvals and alerts"]
  end
  subgraph Web["TanStack Start app"]
    OW["Owner dashboard<br/>inbox, catalog, training, billing"]
    AC["Admin console<br/>plans, payments, usage, logs"]
  end
  subgraph API["Express API"]
    WH["Webhook routes<br/>raw body, signature check"]
    RT["Tenant and admin routes<br/>session, scope, Zod"]
    Q["BullMQ queues"]
    W["Workers<br/>reply, comments, training,<br/>broadcast, follow-up, product index"]
  end
  M --> WH --> Q --> W
  TG --> WH
  OW --> RT
  AC --> RT
  RT --> Q
  W --> AI["AI providers<br/>one interface, fallback chain"]
  W --> QD[("Qdrant<br/>image and training vectors")]
  W --> DB[("MongoDB<br/>tenant-scoped models")]
  W --> RD[("Redis<br/>cache, queues, sessions, locks")]
  RT --> DB
  RT --> RD
  W --> M
```

The API process and the worker process are the same code. `RUN_QUEUE_WORKERS=false` starts a web-only process that enqueues work but does not consume it, so the two roles can be scaled apart.

## Layers

| Layer | What it does | What it must not do |
|---|---|---|
| Route | Auth, role or scope, `validate()` with Zod, response shape | Business logic |
| Handler | Thin, wrapped in `asyncHandler`, no try/catch | Database calls |
| Service | Business rules, quota, cache invalidation, Mongoose | Read `req` or `res` |
| Model | Schema, indexes, the tenant plugin | Business rules |

There is one error handler. Code throws typed errors (each with a code, a status and an operational flag), and the handler is the only place that formats a response.

## From a customer message to a reply

```mermaid
sequenceDiagram
  autonumber
  participant M as Meta platform
  participant W as Webhook route
  participant Q as BullMQ
  participant K as Reply worker
  participant R as Redis
  participant D as MongoDB
  participant A as AI provider chain
  participant G as Graph API
  M->>W: POST event (raw bytes)
  W->>W: verify HMAC-SHA256, fail closed
  W-->>M: 200 at once
  W->>D: find the tenant by channel id
  W->>Q: enqueue, job id = tenant + message id
  Q->>K: job (concurrency per queue)
  K->>D: load tenant, customer, conversation, store the inbound message
  K->>K: checks: handoff, auto-reply on, status, screening
  K->>D: quota and wallet gate before any AI call
  K->>R: FAQ match, then reply cache, then shared in-flight result
  K->>D: retrieve catalog and training passages
  K->>A: generate with bounded retry and fallback
  K->>K: moderate the reply
  K->>D: reserve the reply (unique index), then send
  K->>G: deliver
  K->>D: usage row, wallet charge
```

Two details carry most of the design. The webhook answers before it does any work, because Meta's timeout is short. The queue then provides retries, ordering of concurrency and de-duplication, so a slow provider never blocks the HTTP layer.

## Multi-tenancy

Isolation is enforced in four independent places, so a single mistake does not leak data.

1. **Session-derived scope.** The tenant id comes only from the session. The frontend never sends one.
2. **Forbidden client keys.** `validate()` refuses a body or query that contains `tenantId`, `role` or similar.
3. **A Mongoose plugin.** Every tenant model gets a required, immutable `tenantId`. Queries, updates, deletes and aggregates throw unless they narrow to exactly one tenant. Operators that would widen the match (`$ne`, a multi-value `$in`, an unscoped `$or` branch) do not count.
4. **A greppable opt-out.** Staff code that must span tenants sets one named option, so every cross-tenant read can be found with one search.

Queue payloads must carry a tenant id too. It is required by the type, checked again at enqueue and checked when a worker picks the job up.

## Data stores

| Store | Used for | Rule |
|---|---|---|
| MongoDB | Source of truth for everything | Compound indexes lead with `tenantId` |
| Redis | Cache, BullMQ, sessions, rate limits, locks, pub/sub | A cache, not a database. A cache fault falls through to MongoDB. Rate limits and quota fail closed |
| Qdrant | Product image vectors and training passages | Filtered by tenant |
| Object storage | Product media and inbox attachments | Cloudflare R2 |
| S3 | Database backups | `mongodump` archive |

## Staff and billing

- Staff roles carry scopes from a server-owned catalog. Each admin route declares the scope it needs, and the check runs on the server whatever the UI shows.
- Plans have feature keys and per-meter quotas. An AI wallet is charged after each paid call.
- Payments are manual (bKash, Nagad, Rocket). A tenant pays to the platform and submits a transaction id. Staff approve or reject in the console or from Telegram, and one transaction id can credit only once.

## Providers

Chat, vision, speech-to-text and text-to-speech go through one `AIProvider` interface. Five vendors implement it. The registry is a total record over the vendor slugs, so adding a slug without a factory is a compile error. A chain of tiers runs with bounded retries and falls to the next tier on a failure that another vendor could fix. See [`engineering/reliability.md`](engineering/reliability.md).

## Deployment

| Part | Where |
|---|---|
| Frontend | Vercel |
| API and workers | A Node host, with a split web and worker role available |
| Data | MongoDB Atlas, Redis, Qdrant |
| Media | Cloudflare R2 |
| Backups | S3 |
