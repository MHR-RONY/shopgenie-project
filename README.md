<div align="center">

<img src="assets/banner.svg" alt="ShopGenie banner" width="100%">

<p><code>A multi-tenant AI chatbot SaaS for online shops: signed webhooks, queue workers, a cached and metered reply pipeline, swappable AI providers and four-layer tenant isolation</code></p>

<p>
<a href="https://shop-genie-liard.vercel.app/"><img src="https://img.shields.io/badge/LIVE%20DEMO-shop--genie--liard.vercel.app-fbbf24?style=for-the-badge&labelColor=0B0E1A" alt="Live demo"></a>
<img src="https://img.shields.io/badge/SOURCE-Private%20(samples%20only)-8B7CF6?style=for-the-badge&logo=github&logoColor=C084FC&labelColor=0B0E1A" alt="Source: private, samples only">
<img src="https://img.shields.io/badge/TYPE-Own%20product-6366F1?style=for-the-badge&labelColor=0B0E1A" alt="Own product">
</p>

<p>
<img src="https://img.shields.io/badge/TypeScript%20strict-0B0E1A?style=flat-square&logo=typescript&logoColor=8B7CF6" alt="TypeScript strict">
<img src="https://img.shields.io/badge/Node.js-0B0E1A?style=flat-square&logo=nodedotjs&logoColor=8B7CF6" alt="Node.js">
<img src="https://img.shields.io/badge/Express-0B0E1A?style=flat-square&logo=express&logoColor=8B7CF6" alt="Express">
<img src="https://img.shields.io/badge/MongoDB-0B0E1A?style=flat-square&logo=mongodb&logoColor=8B7CF6" alt="MongoDB">
<img src="https://img.shields.io/badge/Redis-0B0E1A?style=flat-square&logo=redis&logoColor=8B7CF6" alt="Redis">
<img src="https://img.shields.io/badge/BullMQ-0B0E1A?style=flat-square&logo=redis&logoColor=8B7CF6" alt="BullMQ">
<img src="https://img.shields.io/badge/Qdrant-0B0E1A?style=flat-square&logoColor=8B7CF6" alt="Qdrant">
<img src="https://img.shields.io/badge/React%2019-0B0E1A?style=flat-square&logo=react&logoColor=8B7CF6" alt="React 19">
<img src="https://img.shields.io/badge/TanStack%20Start-0B0E1A?style=flat-square&logo=reactquery&logoColor=8B7CF6" alt="TanStack Start">
<img src="https://img.shields.io/badge/Tailwind%20CSS%204-0B0E1A?style=flat-square&logo=tailwindcss&logoColor=8B7CF6" alt="Tailwind CSS 4">
<img src="https://img.shields.io/badge/Vitest-0B0E1A?style=flat-square&logo=vitest&logoColor=8B7CF6" alt="Vitest">
</p>

<p>
<a href="#-showcase-notice">Notice</a> · <a href="#-overview">Overview</a> · <a href="#-preview">Preview</a> · <a href="#-highlights">Highlights</a> · <a href="#-architecture">Architecture</a> · <a href="#-engineering">Engineering</a> · <a href="#-backend-structure">Backend tree</a> · <a href="#-code-samples">Code samples</a> · <a href="#-tech-stack">Tech Stack</a> · <a href="#-whats-in-the-private-repository">Private repo</a> · <a href="#-author">Author</a>
</p>

</div>

<img src="assets/divider.svg" width="100%" alt="">

## ◈ Showcase notice

> **This is a showcase repository.** It contains selected, simplified code samples only. The full source code is private. Please contact me before any use or collaboration: [mhrrony.com](https://mhrrony.com)

ShopGenie is my own product. The live app is at **[shop-genie-liard.vercel.app](https://shop-genie-liard.vercel.app/)**. Nothing in this repository runs on its own. See [What's in the private repository](#-whats-in-the-private-repository). Prompts, persona and style rules, model choices and tuning values are private and are not described here.

<img src="assets/divider.svg" width="100%" alt="">

## ◈ Overview

A shop connects its Facebook Page, Instagram account or WhatsApp Business number. The bot then answers customers about products and prices by text, photo or voice note, using that shop's own catalog and training data. Customers write in Bangla, romanised Bangla and English, often mixed. Owners get a dashboard with a shared inbox and human handoff. Platform staff get an admin console for plans, payments, AI cost and moderation.

This is the project where I show how I **manage, optimise and run** a complex system. It is one TypeScript API plus a pool of queue workers, over MongoDB, Redis and a vector store, with a separate React app. The pages under [`docs/engineering/`](docs/engineering/) go deeper. Start with the system flows if you want to see how the parts connect:

| Topic | The idea in one line | Page |
|---|---|---|
| Cost and tokens | The cheapest answer wins. Most messages never reach a paid call | [`cost-and-token-optimization.md`](docs/engineering/cost-and-token-optimization.md) |
| Reliability | Decide what a failure does before it happens, in one place | [`reliability.md`](docs/engineering/reliability.md) |
| Performance | A performance rule gets a test, not a comment | [`performance-and-scale.md`](docs/engineering/performance-and-scale.md) |
| Security and process | Isolation in four independent layers, tests matched to risk | [`security-and-process.md`](docs/engineering/security-and-process.md) |
| **System flows** | Twelve detailed diagrams: every API call, the gates, chat, the image pipeline, caching, queues, owner, staff and money | [`system-flows.md`](docs/engineering/system-flows.md) |

> **Honest scope.** There is no load test in the repository, so I publish structure and numbers that come from the code (limits, counts, retries), not throughput claims.

<img src="assets/divider.svg" width="100%" alt="">

## ◈ Preview

<table width="100%">
<tr>
<td width="33%" valign="top">

**Landing page**<br/>
<img src="docs/images/home.png" alt="ShopGenie landing page" width="100%">

</td>
<td width="33%" valign="top">

**Owner dashboard**<br/>
<img src="docs/images/user-dashboard.png" alt="ShopGenie owner dashboard" width="100%">

</td>
<td width="33%" valign="top">

**Admin console**<br/>
<img src="docs/images/admin-panel.png" alt="ShopGenie admin console" width="100%">

</td>
</tr>
</table>

<img src="assets/divider.svg" width="100%" alt="">

## ◈ Highlights

<table width="100%">
<tr>
<td width="33%" valign="top">

**Acknowledge first**<br/>
The Meta webhook verifies a signature over the raw bytes, answers 200 at once, then works from a queue.

</td>
<td width="33%" valign="top">

**One reply per message**<br/>
A job id for recent duplicates, and a unique partial index that reserves the reply for good.

</td>
<td width="33%" valign="top">

**Four-layer tenant isolation**<br/>
Session scope, refused client keys, a Mongoose plugin that rejects unscoped queries, and a greppable opt-out.

</td>
</tr>
<tr>
<td width="33%" valign="top">

**A ladder of cheaper answers**<br/>
Wallet gate, screening, FAQ match, reply cache, shared in-flight result, and only then a paid call.

</td>
<td width="33%" valign="top">

**Versioned cache keys**<br/>
The key holds a hash of the settings and the catalog version, so an edit makes old entries unreachable.

</td>
<td width="33%" valign="top">

**In-flight coalescing**<br/>
Identical concurrent questions share one computation through a Redis lock. An outage falls back to computing.

</td>
</tr>
<tr>
<td width="33%" valign="top">

**Swappable AI vendors**<br/>
Five vendors behind one interface, a total registry that fails to compile if one is missing, and a fallback chain.

</td>
<td width="33%" valign="top">

**Failures are classified**<br/>
Every error becomes retry or stop before the queue sees it. Customer-visible sends get one attempt.

</td>
<td width="33%" valign="top">

**Photo and voice**<br/>
Photos are matched against catalog vectors first and a vision model runs only when unsure. Voice is transcribed, then follows the text path.

</td>
</tr>
<tr>
<td width="33%" valign="top">

**Quota and an AI wallet**<br/>
Quota claimed once per message with a conditional update, every call logged with cost, then charged with an idempotency key.

</td>
<td width="33%" valign="top">

**Manual payments, audited**<br/>
Bangladesh mobile money submitted by the tenant, approved by staff in the console or from Telegram, one id can credit once.

</td>
<td width="33%" valign="top">

**Query plans under test**<br/>
A test reads `explain()` and fails if a hot query becomes a collection scan.

</td>
</tr>
</table>

Beyond that: bot training from FAQs, rules, uploaded documents and crawled pages, Page comment moderation, broadcasts and follow-ups with quiet hours, support tickets, announcements, a staff role and scope system, and a database backup to S3.

<img src="assets/divider.svg" width="100%" alt="">

## ◈ Architecture

One codebase runs as the API and as the worker pool. `RUN_QUEUE_WORKERS=false` starts a web-only process that enqueues but does not consume, so the two roles can scale apart.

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

### From a customer message to a reply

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
  Q->>K: job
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

### The ladder of cheaper answers

```mermaid
flowchart TD
  A["Inbound message"] --> B{"Quota and wallet<br/>allow a reply?"}
  B -- no --> B1["Canned notice, no AI call"]
  B -- yes --> C{"Screening:<br/>needs a person?"}
  C -- yes --> C1["Hand off and open a ticket, no AI call"]
  C -- no --> D{"FAQ match?"}
  D -- yes --> D1["Stored answer"]
  D -- no --> E{"Reply cache hit?"}
  E -- yes --> E1["Cached reply"]
  E -- no --> F{"Same question already<br/>being computed?"}
  F -- yes --> F1["Wait for that result"]
  F -- no --> G["Retrieve, build prompt, call the provider"]
  G --> H["Moderate, cache, send, log cost"]
```

### Tenant isolation

```mermaid
flowchart LR
  R["Request or job"] --> L1["1 Tenant id from the session<br/>or the job payload only"]
  L1 --> L2["2 validate() refuses tenantId,<br/>role and scopes from the client"]
  L2 --> L3["3 Mongoose plugin: every query and<br/>aggregate must narrow to one tenant"]
  L3 --> L4["4 Cross-tenant reads use one named<br/>option, so they can be found by search"]
  L3 -. "unscoped or widened filter" .-> X["Throws before the query runs"]
```

### Data model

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
  WALLET ||--o{ LEDGER_ENTRY : records
  MESSAGE ||--o{ AI_CALL_LOG : costs
```

More: [`docs/engineering/system-flows.md`](docs/engineering/system-flows.md) (twelve detailed flows) · [`docs/architecture.md`](docs/architecture.md) · [`docs/database-design.md`](docs/database-design.md) · [`docs/api-overview.md`](docs/api-overview.md)

<img src="assets/divider.svg" width="100%" alt="">

## ◈ Engineering

The full write-ups are in [`docs/engineering/`](docs/engineering/). This is the short version.

### Cost and tokens

| Technique | What it does |
|---|---|
| Gate before the call | The wallet is checked before any AI call. A quota unit is claimed once per message with an atomic conditional update, so a retry never charges twice |
| FAQ short-circuit | A deterministic match answers common questions with the stored answer, and declines on a specific price or SKU question so a stale answer is never given for a live fact |
| Reply cache | Only for the first turn of a thread, so one customer's context cannot reach another. The key holds the tenant, a hash of the prompt settings, the catalog version and the channel |
| In-flight coalescing | One computation for identical concurrent questions |
| Resumable reply | A generated reply is kept briefly under the inbound message id, so a retried job does not pay again |
| Prompt shape | The system prompt is a pure function of settings, ordered from least to most often edited, so the prefix is byte-identical and vendor prompt caches can hit |
| Bounded retrieval | Text search plus exact SKU for products, vectors only for photos and training, with a result cap and a character budget |
| A cap on every call | Each kind of call has an explicit output cap, with a floor for models that spend budget on reasoning |
| Photo before vision | Resize, embed, match. A vision model runs only when the match is not confident |
| Metering | One usage row per call with provider, feature, tokens, cached tokens, latency and cost, then a wallet charge with an idempotency key. An unpriced call gets a fallback charge, never a free one |

### Reliability

| Challenge | What I did |
|---|---|
| **A slow endpoint gets disabled by Meta** | Verify, answer 200, then process from a queue |
| **The same message arrives twice** | Tenant-prefixed job id, then a unique partial index that reserves the reply. The reservation is released when a send fails and kept when delivery is unknown |
| **A retry that would message a customer twice** | Broadcasts and follow-ups get one attempt and re-enqueue themselves per batch |
| **Retrying what cannot succeed** | The worker classifies every failure. Quota, channel auth, validation and not-found stop at once, an AI error follows its own flag, unknown faults retry |
| **A 429 that wakes every job together** | Jittered backoff, honouring `Retry-After` up to a cap |
| **A bad key buying nothing from the next vendor** | A 401 or 403 is deterministic for that vendor and moves the chain on. A 400 stops the chain, because our request is wrong everywhere |
| **A vendor echoing the prompt into logs** | Clients see two fixed sentences. The vendor's text goes to the log, truncated |
| **Cache or limiter down** | The cache fails open to MongoDB. Rate limits, quota and one-time codes fail closed with a 503 |
| **A deploy cutting a job in half** | Shutdown drains in order: HTTP, scheduler, workers (waiting for the job in flight), queues, subscribers, buffered logs, then the databases, with a hard timer |

### Performance

| Challenge | What I did |
|---|---|
| **A badge that scanned every tenant** | `{ flaggedAt: { $ne: null } }` cannot use a partial index. I changed it to `$type: "date"` and added a test that reads `explain()` and a control that proves the old form scans |
| **Indexes that match the access path** | 44 compound indexes lead with `tenantId`. Partial indexes serve queued jobs, scheduled broadcasts and flagged conversations |
| **Read-modify-write races** | Quota, wallet, unread counts and stock use atomic `$inc` |
| **Cache invalidation that misses a key** | Version counters make old keys unreachable, and tenant invalidation uses `SCAN` in batches, never `KEYS` |
| **Page boundaries repeating rows** | Every list sort ends in `_id` |

### Security and process

| Challenge | What I did |
|---|---|
| **A forged webhook** | HMAC over the raw bytes, constant-time compare, only `sha256=`, fail closed, and the reason is never returned |
| **Stored channel keys leaking** | AES-256-GCM with a version prefix, no plaintext fallback, `select: false`, masked previews only |
| **A widened tenant filter** | The plugin rejects `$ne`, a multi-value `$in`, and an `$or` with an unscoped branch |
| **Customer chat in logs** | Message text is redacted, so the log says a message was processed, not what it said |
| **Tests that match the risk** | Full coverage for money, auth, isolation, quota, signatures and fail-closed paths. 214 test files, run serially against an in-memory MongoDB. Live vendor tests are gated behind a flag and skip themselves when a key is missing |

<img src="assets/divider.svg" width="100%" alt="">

## ◈ Backend structure

The layout of the private backend (331 TypeScript files outside tests, in 42 folders). Files marked **sample** are published in [`code-samples/`](code-samples/). The rest are private.

```text
server/
├── package.json · tsconfig.json
└── src/
    ├── index.ts · bootstrap.ts · app.ts   # boot, shutdown, middleware order (private)
    ├── config/                  # environment, validated with Zod at boot
    ├── db/
    │   ├── tenantPlugin.ts      # sample: tenant isolation as a Mongoose plugin
    │   └── mongo · types
    ├── cache/
    │   ├── redis.ts             # sample: read-through cache, namespaced keys, batched invalidation
    │   ├── lock.ts              # sample: in-flight coalescing
    │   └── pubsub.ts            # config changes reach every replica
    ├── queue/
    │   ├── queues.ts            # sample: per-queue retention, backoff, attempts, concurrency
    │   ├── worker.ts            # sample: failure classification, tenant-bound logs, drain on stop
    │   ├── enqueue.ts           # sample: tenant-prefixed job ids, atomic bulk add
    │   ├── job.types.ts         # sample: typed payloads with a tenant check
    │   └── connection.ts
    ├── errors/index.ts          # sample: typed errors with codes, status, safe fields, log context
    ├── middleware/
    │   ├── validate.ts          # sample: refuses client tenant and role fields
    │   ├── errorHandler.ts      # sample: the one place that formats errors
    │   └── auth · asyncHandler · requestContext
    ├── channels/
    │   ├── webhookVerify.ts     # sample: signature check and handshake
    │   └── webhook.routes · outbound · metaOauth · credentials · integrations ... (private)
    ├── ai/
    │   ├── provider.types.ts    # sample: one provider interface
    │   ├── registry.ts          # sample: lazy, memoised, total registry and the fallback chain
    │   ├── withRetry.ts         # sample: bounded retry, jitter, chain rules
    │   ├── providers/           # five vendor adapters (private)
    │   └── promptBuilder · callLog · aiRates · embeddings/ (private)
    ├── bot/                     # 54 files: the reply pipeline, training, photo, voice (private)
    │   └── replyCache.ts        # sample: versioned cache key (word list replaced)
    ├── billing/                 # plans, quota, wallet, payments, invoices (private)
    ├── admin/                   # 42 files: the staff console, roles and scopes (private)
    ├── telegram/ · onboarding/ · comments/ · followups/ · broadcasts/ · webchat/ ...  (private)
    ├── products/ · orders/ · customers/ · inbox/ · tickets/ · notifications/ ... (private)
    ├── vectordb/                # Qdrant client and product vectors (private)
    ├── observability/           # pino logger with redaction (private)
    └── backup/ · storage/ · mail/ · security/ · net/ (SSRF guard)  (private)

server/tests/                    # 214 test files: unit, integration, live (gated) (private)
```

### How a request moves through these folders

`POST /api/webhooks` (a customer message)

| Step | File | What happens |
|---|---|---|
| 1 | `app.ts` | `express.raw` is mounted on `/api/webhooks` before the JSON parser, because the signature covers the exact bytes |
| 2 | `channels/webhookVerify.ts` | Check the `sha256=` header against the raw body in constant time. Missing secret fails closed |
| 3 | `channels/webhook.routes.ts` | Answer 200, then ingest without blocking |
| 4 | `queue/enqueue.ts` | A tenant-prefixed job id. A duplicate delivery is a no-op |
| 5 | `queue/worker.ts` | Check the tenant scope, bind the log to tenant and job, run the handler, classify any failure |
| 6 | `bot/replyWorker.ts` | Wallet gate, screening, FAQ, cache, coalescing, retrieval, provider call, moderation |
| 7 | `ai/registry.ts` and `ai/withRetry.ts` | The chain of tiers, with bounded retries |
| 8 | `bot/replyWorker.ts` | Reserve the reply with the unique index, send, record the usage and charge |

### Frontend structure

```text
src/
├── routes/                      # 54 file-based routes (TanStack Router)
│   ├── index · about · contact · login · signup · verify-email · reset-password
│   ├── dashboard · inbox · products · orders · customers · broadcasts · comments · tickets
│   ├── bot-settings · bot-training · connect · onboarding · ai-setup · analytics · billing
│   └── admin.*                  # 25 console routes: plans, payments, usage, API costs, AI providers, logs, roles, team ...
├── components/
│   ├── TenantGuard.tsx · FeatureGate.tsx · AccountPendingScreen.tsx
│   ├── WorkspaceShell · WorkspaceSidebar · BotChat · InterviewChat · TrainingBudget
│   ├── admin/ · billing/ · landing/ · legal/ · orders/
│   └── ui/                      # shadcn/ui primitives
├── lib/api/
│   ├── http.ts                  # sample: typed client, never sends a tenant id
│   ├── hooks.ts                 # sample: shared query hooks and defaults
│   └── keys · format · queries/ (one file per domain) · types/
└── test/                        # frontend tests
```

<img src="assets/divider.svg" width="100%" alt="">

## ◈ Code samples

Fifteen backend files and two frontend files (about 3,800 lines), copied from the production source. I added a header comment to each. References to private project documents were reworded, one word list in `replyCache.ts` was replaced by a neutral placeholder, and nothing else was edited. They do not run on their own, because the models, config and workers around them are private.

### Backend

| File | What it shows |
|---|---|
| [`db/tenantPlugin.ts`](code-samples/backend/db/tenantPlugin.ts) | Tenant isolation as a plugin. Rejects `$ne`, a multi-value `$in` and an unscoped `$or` branch, and guards aggregates |
| [`channels/webhookVerify.ts`](code-samples/backend/channels/webhookVerify.ts) | Signed webhook over raw bytes, constant-time compare, fail closed, handshake |
| [`cache/lock.ts`](code-samples/backend/cache/lock.ts) | In-flight coalescing with a token-checked Redis lock and a fallback when Redis is down |
| [`cache/redis.ts`](code-samples/backend/cache/redis.ts) | Redis as a cache: read-through, namespaced keys, fail-fast settings, batched invalidation |
| [`bot/replyCache.ts`](code-samples/backend/bot/replyCache.ts) | A cache key that makes invalidation unnecessary, and a resumable reply |
| [`queue/queues.ts`](code-samples/backend/queue/queues.ts) | Retention, backoff, attempts and concurrency chosen per queue, with the reason in each case |
| [`queue/worker.ts`](code-samples/backend/queue/worker.ts) | Failure classification, tenant-bound logging, drain on shutdown |
| [`queue/enqueue.ts`](code-samples/backend/queue/enqueue.ts) | The one sanctioned way to add a job, tenant-prefixed ids, atomic bulk add |
| [`queue/job.types.ts`](code-samples/backend/queue/job.types.ts) | Typed payloads with a runtime tenant check |
| [`ai/provider.types.ts`](code-samples/backend/ai/provider.types.ts) | One provider interface, `null` for unmeasured usage, byte-based image type detection |
| [`ai/registry.ts`](code-samples/backend/ai/registry.ts) | Swappable vendors, a total registry, lazy and memoised clients, a fallback chain |
| [`ai/withRetry.ts`](code-samples/backend/ai/withRetry.ts) | Jittered retries, `Retry-After`, deterministic failures, vendor wording kept out of messages |
| [`errors/index.ts`](code-samples/backend/errors/index.ts) | A typed error hierarchy with safe fields and log-only context |
| [`middleware/validate.ts`](code-samples/backend/middleware/validate.ts) | Validation that refuses client tenant and role fields |
| [`middleware/errorHandler.ts`](code-samples/backend/middleware/errorHandler.ts) | One place that formats every error |

### Frontend

| File | What it shows |
|---|---|
| [`http.ts`](code-samples/frontend/http.ts) | A typed API client with an error-code union that mirrors the server, and no tenant id |
| [`hooks.ts`](code-samples/frontend/hooks.ts) | Shared query hooks and defaults |

<img src="assets/divider.svg" width="100%" alt="">

## ◈ Tech Stack

| Layer | Technologies | Purpose |
|---|---|---|
| Frontend | TanStack Start and Router, React 19, TypeScript, Vite, Bun | Server-rendered app with file-based routes |
| UI | Tailwind CSS 4, shadcn/ui (Radix), TanStack Query | Components and server state |
| Backend | Node.js 20+, Express 4, TypeScript (strict, ESM) | API and workers from one codebase |
| Database | MongoDB with Mongoose 8 | About 45 models, tenant-scoped |
| Queue | BullMQ on Redis | Eight queues with their own policies |
| Cache and sessions | Redis (ioredis), express-session with a Redis store | Cache, locks, rate limits, sessions |
| Vector search | Qdrant with multimodal embeddings | Product photos and training passages |
| AI | Five vendors behind one interface | Chat, vision, speech to text, text to speech |
| Channels | Meta Graph API, WhatsApp Cloud API, Telegram Bot API | Customer messaging and staff approvals |
| Storage | Cloudflare R2, Amazon S3 | Media and database backups |
| Mail | Brevo | Codes and notices |
| Logging | pino with redaction | Structured logs without customer text |
| Testing | Vitest, supertest, in-memory MongoDB | 214 server test files |

<img src="assets/divider.svg" width="100%" alt="">

## ◈ My role

I designed and built the whole product: the data model and tenant isolation, the webhook and queue pipeline, the reply pipeline and its cost controls, the provider layer, billing and the wallet, the admin console and its permission model, the tests, and the frontend.

<img src="assets/divider.svg" width="100%" alt="">

## ◈ What's in the private repository

This repository is a guided excerpt. These parts exist in the full project and are **not published here**:

| Area | Private |
|---|---|
| Reply pipeline | The reply worker, prompt builder and directives, FAQ matching, photo and voice handling, moderation rules, and everything that tunes how the bot writes |
| Backend | The other 40 or so modules: billing, admin, channels, comments, broadcasts, onboarding, Telegram, products, orders and more |
| Vendors | The five provider adapters, model choices, price tables and escalation rules |
| Frontend | All 54 routes and the components behind them |
| Tests | The 214 test files and their harness |
| Configuration | Environment files, deployment and process settings |
| Content | Tenant data, catalogs, conversations, wallet and payment records |

[`.env.example`](.env.example) lists the names of the variables the API reads, with placeholder values only.

<img src="assets/divider.svg" width="100%" alt="">

## ◈ Author

**Mhr Rony**: Full-stack developer (MERN and TypeScript) from Bangladesh. Founder of DevStation IT.

<p>
  <a href="https://mhrrony.com"><img src="https://img.shields.io/badge/Portfolio-mhrrony.com-0B0E1A?style=flat-square&logo=googlechrome&logoColor=9B8CFA" alt="Portfolio"></a>
  <a href="https://github.com/MHR-RONY"><img src="https://img.shields.io/badge/GitHub-MHR--RONY-0B0E1A?style=flat-square&logo=github&logoColor=EEF0FA" alt="GitHub"></a>
  <a href="https://devstationit.com"><img src="https://img.shields.io/badge/DevStation%20IT-devstationit.com-0B0E1A?style=flat-square&logo=googlechrome&logoColor=8B7CF6" alt="DevStation IT"></a>
</p>

<sub>All rights reserved. See [LICENSE](LICENSE). Please contact me before any use or collaboration.</sub>
