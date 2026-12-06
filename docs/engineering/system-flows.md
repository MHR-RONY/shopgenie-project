# System flows

The detailed diagrams of how ShopGenie works inside. Each section is one flow, drawn at the level of the real modules. Numbers that tune the bot (thresholds, prompts, model names, prices) are not shown. Where a rule exists, the diagram names the rule and not its value.

| # | Flow |
|---|---|
| 1 | [Every API call, from socket to response](#1-every-api-call-from-socket-to-response) |
| 2 | [Who may do what: the gates](#2-who-may-do-what-the-gates) |
| 3 | [Fast response: what is synchronous and what is not](#3-fast-response-what-is-synchronous-and-what-is-not) |
| 4 | [Chat: one customer message, every stage](#4-chat-one-customer-message-every-stage) |
| 5 | [Chat: the human side (handoff, agent reply, web chat)](#5-chat-the-human-side) |
| 6 | [Image pipeline: indexing a catalog photo](#6-image-pipeline-indexing-a-catalog-photo) |
| 7 | [Image pipeline: a customer photo](#7-image-pipeline-a-customer-photo) |
| 8 | [Caching: every layer and how each one is kept fresh](#8-caching-every-layer-and-how-each-one-is-kept-fresh) |
| 9 | [Queues and workers](#9-queues-and-workers) |
| 10 | [How the owner manages the shop](#10-how-the-owner-manages-the-shop) |
| 11 | [How platform staff manage everything](#11-how-platform-staff-manage-everything) |
| 12 | [Money: quota, wallet and payment approval](#12-money-quota-wallet-and-payment-approval) |

---

## 1. Every API call, from socket to response

The order of the middleware is a contract. Webhooks come before the JSON parser, because their signature covers the raw bytes. Health checks come before anything that needs a database.

```mermaid
flowchart TD
  A["TCP connection<br/>trust proxy = 1, real client IP"] --> B["helmet<br/>CORP same-site, no x-powered-by"]
  B --> C["cors<br/>allow-list from config, credentials on,<br/>x-request-id and retry-after exposed"]
  C --> D["requestContext<br/>request id, logger bound to it"]
  D --> E["cookieParser"]
  E --> F{"Path starts with<br/>/api/webhooks ?"}
  F -- yes --> F1["express.raw<br/>Buffer, 1 MB cap"]
  F -- no --> F2["express.json 1 MB<br/>+ urlencoded"]
  F1 --> G
  F2 --> G["session<br/>Redis store, rolling,<br/>httpOnly, SameSite Lax"]
  G --> H{"Which router?"}

  H -- "/api/health" --> H1["200, never touches a database"]
  H -- "/api/ready" --> H2["200 or 503<br/>MongoDB and Redis status"]
  H -- "/api/webhooks" --> W["Webhook routers<br/>see flow 3 and 4"]
  H -- "/api/admin/*" --> S["Staff routers<br/>flow 2, staff chain"]
  H -- "/api/*" --> T["Tenant routers<br/>flow 2, tenant chain"]

  subgraph Router["Inside any router"]
    direction TB
    R1["Route guards<br/>requireAuth, requireActivatedTenant,<br/>requireRole or requireScope"] --> R2["rate limiter<br/>Redis, fails closed"]
    R2 --> R3["validate<br/>Zod, refuses tenantId, role, scopes"]
    R3 --> R4["asyncHandler<br/>thin handler, no try or catch"]
    R4 --> R5["service<br/>rules, quota, cache, Mongoose"]
    R5 --> R6["JSON response<br/>typed shape"]
  end

  S --> R1
  T --> R1
  R1 -. "AppError" .-> X
  R2 -. "503 RATE_LIMITED" .-> X
  R3 -. "ZodError" .-> X
  R5 -. "any throw" .-> X
  X["errorHandler<br/>the only place that formats errors"] --> Y["code, status, field map.<br/>Unknown errors become a generic 500,<br/>the real message goes to the log"]
```

What the one error handler normalises: Zod errors become a field map, Mongoose validation errors are reported per field, a bad ObjectId is reported as 404 (so probing cannot tell "invalid id" from "not yours"), a duplicate key becomes a 409 naming the field, and body-parser errors become a 400. The client has a matching union of error codes, and a test fails if the server list and the client union drift.

---

## 2. Who may do what: the gates

Two separate identities exist and they never share a session: a **tenant user** (shop owner or team member) and **platform staff**.

```mermaid
flowchart TD
  subgraph Tenant["Tenant chain  /api/*"]
    direction TB
    T1["requireAuth<br/>session has a tenant user?"] -->|no| T1x["401 UNAUTHENTICATED"]
    T1 -->|yes| T2["requireActivatedTenant<br/>workspace approved by staff?"]
    T2 -->|"no"| T2x["403 ACCOUNT_PENDING<br/>body says awaiting_review, rejected or never_submitted"]
    T2 -->|yes| T3["requireRole<br/>owner, admin, agent"]
    T3 -->|no| T3x["403 FORBIDDEN"]
    T3 -->|yes| T4["plan feature check<br/>is this feature in the plan?"]
    T4 -->|no| T4x["403 PLAN_FEATURE_REQUIRED<br/>carries the plan that unlocks it"]
    T4 -->|yes| T5["validate<br/>no client tenantId, role or scopes"]
    T5 --> T6["handler reads tenantId(req)<br/>from the session only"]
  end

  subgraph Staff["Staff chain  /api/admin/*"]
    direction TB
    S1["requireStaff<br/>session has a staff identity?"] -->|no| S1x["401"]
    S1 -->|yes| S2["requireScope with one named scope<br/>from a server-owned catalog"]
    S2 -->|"missing scope"| S2x["403 FORBIDDEN"]
    S2 -->|"has scope or superadmin"| S3["handler<br/>may use the greppable cross-tenant opt-out"]
  end

  T6 --> M["Mongoose tenant plugin<br/>every query must narrow to one tenant"]
  S3 --> M2["Mongoose tenant plugin<br/>unless the opt-out is set"]
```

The billing router uses only the first gate. A workspace that is still pending can therefore open billing, pay, and be activated, without being able to reach the rest of the product.

**Session handling:** the session id is regenerated on login and sign-up, which prevents fixation. Cookies are httpOnly, `Secure` in production and `SameSite=Lax`, because the redirect back from Meta is a cross-site navigation and `Strict` would drop the session on return. Passwords use Argon2id. A dummy verification burns the same CPU when no account matches, so login timing does not reveal which emails exist.

---

## 3. Fast response: what is synchronous and what is not

The rule is to answer first and work after. Only the minimum runs while the caller waits.

```mermaid
sequenceDiagram
  autonumber
  participant M as Meta
  participant R as Webhook route
  participant D as MongoDB
  participant Q as BullMQ
  participant W as Worker pool
  M->>R: POST event, raw bytes
  Note over R: Synchronous. Only these steps are on the caller's clock
  R->>R: verify signature, constant time, fail closed
  R-->>M: 200 { received: true }
  Note over R,Q: Everything below runs after the response
  R->>D: resolve tenant from the channel id
  R->>Q: enqueue with tenant-prefixed job id
  Note over Q,W: Asynchronous, with its own retries and concurrency
  Q->>W: inbound-message job
  W->>W: full reply pipeline, flow 4
```

How the rest of the system stays fast:

| Technique | Where | Effect |
|---|---|---|
| Answer 200 before the work | webhook route | Meta never waits on a model call |
| Highest concurrency on the customer queue | queue config | Most of a reply's time is idle waiting on a provider, so many run at once |
| Skip the paid call whenever possible | the ladder (flow 4) | Fast answers for FAQ, cache and shared in-flight results |
| One memoised client per vendor | AI registry | Keep-alive survives, so there is no TLS handshake per reply |
| `lean()` and `select()` on reads | services | Plain objects and only the fields needed |
| Parallel independent reads | `Promise.all` | Counts and lookups run together |
| Indexes that match the query | models | Compound indexes lead with `tenantId`, partial indexes for hot subsets |
| Fail fast on Redis outage | cache client | No offline queue, so a dead cache never stalls a request |

---

## 4. Chat: one customer message, every stage

This is the whole reply pipeline. Each diamond is a place where the message can leave the paid path.

```mermaid
flowchart TD
  IN["Inbound job<br/>tenant, channel, external message id, payload"] --> L1["Load tenant, customer, conversation<br/>store the inbound message"]
  L1 --> G1{"Conversation closed,<br/>or handed to a person?"}
  G1 -- yes --> STOP1["Store only. A human answers"]
  G1 -- no --> G2{"Bot paused or auto-reply off?"}
  G2 -- yes --> STOP2["Store only. No retrieval, no cost"]
  G2 -- no --> G3{"Already answered?<br/>fast pre-check on the reply index"}
  G3 -- yes --> STOP3["Done. Skips a redundant call"]
  G3 -- no --> MEDIA{"Message type"}

  MEDIA -- "voice" --> V1["Plan feature check, then transcribe"]
  V1 --> TXT
  MEDIA -- "photo" --> IMG["Image lookup<br/>flow 7"]
  IMG --> TXT
  MEDIA -- "text" --> TXT["Text to answer"]

  TXT --> SC{"Inbound screening<br/>danger, abuse, off-topic?<br/>plain rules, no model"}
  SC -- yes --> HO["Hand off, open a ticket,<br/>notify the owner"]
  SC -- no --> QG{"Wallet gate<br/>spendable balance above zero?"}
  QG -- no --> BUSY["Busy notice, no AI call"]
  QG -- yes --> CLAIM["Claim the quota unit once<br/>conditional update on quotaChargedAt"]

  CLAIM --> FAQ{"FAQ match?"}
  FAQ -- yes --> FAQA["Stored answer<br/>optional small rewrite to fit the thread"]
  FAQ -- no --> CK["Build the cache identity<br/>tenant, settings hash, catalog version,<br/>channel, customer context tag"]
  CK --> CH{"First turn of the thread<br/>and a cache hit?"}
  CH -- yes --> CHA["Cached reply"]
  CH -- no --> CO{"Another worker already<br/>computing the same key?"}
  CO -- yes --> COA["Wait for its published result<br/>poll, up to a short deadline"]
  CO -- no --> LOCK["Take the Redis lock"]
  COA -. "timeout" .-> LOCK

  LOCK --> RT1["Retrieve products<br/>text search plus exact SKU"]
  LOCK --> RT2["Retrieve training passages<br/>vectors, only if the shop has a ready corpus"]
  RT1 --> PR["Build the prompt<br/>pure function of settings, history trimmed,<br/>per-message data goes in the user message"]
  RT2 --> PR
  PR --> AIC["Provider chain<br/>bounded retry, fallback tiers"]
  AIC --> RES["Store the generated reply for retries<br/>resumable key"]

  FAQA --> MOD
  CHA --> MOD
  RES --> MOD{"Moderate the reply<br/>synchronous rules"}
  MOD -- "blocked" --> HO2["Do not send. Hand to a person<br/>and flag for staff review"]
  MOD -- ok --> RSV["Reserve the reply<br/>unique partial index on replyToExternalId"]
  RSV -- "already reserved" --> DUP["Stop. Someone else sent it"]
  RSV -- won --> SEND["Send through the channel<br/>typing delay, signature"]
  SEND -- "send failed" --> REL["Release the reservation, so a retry can resend"]
  SEND -- ok --> REC["Record the message, write the cache,<br/>usage row, wallet charge with idempotency key"]
```

Where the failure rules apply in this flow:

- A quota failure is never retried. The unit is already claimed, and a second provider call would spend another.
- An empty completion is a failure. Sending it would deliver a blank message.
- The reservation is kept when delivery is unknown, so a retry cannot send twice.
- Everything between "claim" and "record" can be retried safely because each write is conditional or keyed.

---

## 5. Chat: the human side

### Handoff and the shared inbox

```mermaid
stateDiagram-v2
  [*] --> BotHandling: first message
  BotHandling --> HandedOff: screening, moderation block,<br/>a handoff trigger, owner takes over
  HandedOff --> BotHandling: owner turns AI back on
  HandedOff --> Assigned: assign to a team member
  Assigned --> HandedOff: unassign
  BotHandling --> Resolved: an agent resolves it
  HandedOff --> Resolved: an agent resolves it
  Assigned --> Resolved: an agent resolves it
  Resolved --> [*]
```

A conversation an agent resolved is not reopened by a later bot reply. A blocked reply is not dropped. It sets a hand-off flag, so the customer's question stays in the inbox as unanswered work and also appears in the staff review queue.

### An agent replies from the dashboard

```mermaid
sequenceDiagram
  autonumber
  actor A as Team member
  participant API as Inbox route
  participant S as inbox.service
  participant D as MongoDB
  participant O as outbound
  participant C as Channel API
  A->>API: POST message or attachment
  API->>API: requireAuth, activated, role, validate
  API->>S: sendAgentMessage
  S->>D: load the conversation inside this tenant
  S->>O: send through the right channel
  O->>C: Graph API or WhatsApp Cloud API
  C-->>O: platform message id
  S->>D: store the message with the platform id
  S->>D: update the conversation summary and unread counts
  S-->>A: stored message
```

### Web chat widget

```mermaid
flowchart LR
  P["Shop's website<br/>embeds a script"] --> K["Site key<br/>random, unique per tenant"]
  K --> R["Web chat routes<br/>mounted before the authenticated channel router"]
  R --> RL["Limiter per IP and per key plus session<br/>Redis, reuses the auth limiter code"]
  RL --> CORS["Own CORS check<br/>the global one rejects unknown origins"]
  CORS --> IN["Store the visitor message"]
  IN --> QQ["Same inbound queue and reply pipeline"]
  QQ --> POLL["Visitor polls for replies after a message id"]
```

The widget has no login. The site key only identifies the tenant. Quota, pause state, hand-off and moderation are not re-implemented here. They are enforced by the same reply worker as every other channel.

---

## 6. Image pipeline: indexing a catalog photo

Every product photo becomes a vector, so that a customer's photo can later be matched to it.

```mermaid
flowchart TD
  U["Owner saves a product with photos"] --> ST["Photos stored in object storage<br/>URL kept on the product media row"]
  ST --> AV{"Photo search<br/>configured?"}
  AV -- no --> SKIP["Product saved, no indexing"]
  AV -- yes --> ES["Mark each image as pending index"]
  ES --> EQ["Enqueue product-index jobs in one bulk call<br/>de-duplicated by tenant + product + image, bounded by a timeout"]
  EQ -. "enqueue fails or times out" .-> EQF["Product still saves.<br/>Images are marked not indexed, so they are not searchable yet"]
  EQ --> W["product-index worker<br/>own concurrency, more attempts, longer backoff"]
  W --> RL{"Within the per-minute<br/>embedding budget?"}
  RL -- no --> DELAY["Delay and retry"]
  RL -- yes --> DL["Download with timeout and size cap"]
  DL --> RS["Resize to a small longest edge<br/>compact JPEG, skipped when already small"]
  RS --> EM["Embed with the multimodal model<br/>usage logged and charged"]
  EM --> UP["Upsert one point in the vector store<br/>payload carries tenantId and productId"]
  UP --> OK["Mark the image indexed"]
  EM -. "provider or store down" .-> RT["Retry with backoff<br/>the failure classifier decides"]
  UP -. "not configured" .-> NC["Stop without retry<br/>photo lookup falls back to vision"]
```

Two rules are worth stating. A write with a blank tenant id is refused, because it would create a point that no filtered search can return and no delete can clean up. Deleting a product deletes its vectors.

---

## 7. Image pipeline: a customer photo

```mermaid
flowchart TD
  P["Customer sends a photo"] --> DL["Download from the platform<br/>timeout and size cap"]
  DL -- "fails or too large" --> FAIL["Reason recorded, text path continues"]
  DL --> RS["Resize for embedding<br/>EXIF rotated, small longest edge, JPEG"]
  RS --> EMB["Embed the query image<br/>idempotency key, usage logged and charged"]
  EMB -- "embedding unavailable" --> VF
  EMB --> SR["Vector search<br/>tenant filter is part of the query"]
  SR -- "store not configured or down" --> VF
  SR --> N{"Any matches?"}
  N -- none --> VF["Vision fallback<br/>a small description call with its own cap and deadline"]
  N -- yes --> FL{"Every score below the<br/>judge floor?"}
  FL -- yes --> NS["Not stocked<br/>no judge call, saves a paid step"]
  FL -- no --> CL["Classify the matches<br/>best score per product"]

  CL --> DEC{"Decision"}
  DEC -- "top score high and leads<br/>the runner-up by a margin" --> CONF["Confident<br/>one product, still verified below"]
  DEC -- "plausible" --> SHORT["Shortlist<br/>a few distinct products"]
  DEC -- "below the shortlist floor" --> NONE["None"]

  CONF --> JG
  SHORT --> JG["Photo judge<br/>compares the customer photo with the<br/>catalog photos of each shortlisted product"]
  NONE --> JG

  JG --> VD{"Verdict"}
  VD -- same --> SAME{"Colour contradicts<br/>the product name?"}
  SAME -- yes --> SIMILAR
  SAME -- no --> CAT["Answer from this catalog product"]
  VD -- similar --> SIMILAR["Offer a few similar products<br/>only from the best product's category"]
  VD -- detail --> NEEDP["Ask for a clearer photo"]
  VD -- other --> NS

  VF --> DESC["Describe the photo in text<br/>and continue as a normal text question"]

  CAT --> PRD["Products handed to the prompt as retrieved products"]
  SIMILAR --> PRD
  NS --> NSG["Sales guidance for a product the shop does not stock"]
  NEEDP --> NPG["Guidance to ask for a better photo"]
```

Why the order matters for cost: a resize removes most of the embedding tokens, a score floor avoids the judge call on hopeless matches, and the vision model runs only when embedding or search is unavailable, or finds nothing. A silent failure of the vector store sends every photo to the vision path, which costs far more. The code logs it, and a live check after a client upgrade is part of the routine.

---

## 8. Caching: every layer and how each one is kept fresh

```mermaid
flowchart TB
  subgraph Hot["Per-request caches in Redis"]
    direction TB
    C1["Config cache<br/>bot settings, tenant config, plan catalog<br/>read through, TTL in minutes"]
    C2["Reply cache<br/>first turn only<br/>key = tenant + settings hash + catalog version + channel + context tag + question hash"]
    C3["Resumable reply<br/>key = tenant + inbound message id<br/>short TTL"]
    C4["Catalog query cache<br/>keyed by catalog version"]
    C5["FAQ index<br/>per tenant, rebuilt when FAQs change"]
    C6["Training retrieval cache<br/>keyed by training version"]
    C7["Reporting rollups<br/>dashboard and analytics, short TTL"]
  end
  subgraph Coord["Coordination in Redis"]
    direction TB
    K1["Coalescing lock + result key<br/>one computation per identical question"]
    K2["Rate limit counters<br/>fail closed"]
    K3["One-time code attempt counters<br/>atomic INCR, fail closed"]
    K4["Sessions<br/>rolling"]
    K5["Pub/sub channel<br/>platform AI settings changed"]
  end
  subgraph Proc["In-process"]
    direction TB
    P1["Provider clients<br/>one per vendor, memoised"]
    P2["Provider enablement snapshot<br/>reloaded on pub/sub message and on reconnect"]
  end
```

### How each layer stays correct

```mermaid
flowchart LR
  subgraph W["A write happens"]
    A1["Tenant edits bot settings"] --> B1["invalidate config keys at once"]
    A1 --> B2["settings hash changes<br/>so reply-cache keys change"]
    A2["Tenant edits a product"] --> C1["bumpCatalogVersion"]
    C1 --> C2["reply-cache and catalog-query keys<br/>embed the version, so old ones are unreachable"]
    A3["Tenant edits FAQs or training"] --> D1["training version moves<br/>FAQ index and retrieval keys change"]
    A4["Staff change AI providers"] --> E1["publish on the config channel"]
    E1 --> E2["every replica reloads its snapshot"]
  end
```

| Layer | Freshness strategy | If Redis is down |
|---|---|---|
| Config | Invalidate on write, TTL as a backstop | Falls through to MongoDB |
| Reply cache | Versioned key, so no invalidation code | Miss, the model answers |
| Catalog and training | Version counters | Miss, query MongoDB |
| Coalescing | Token-checked lock with a TTL | Computes directly |
| Rate limits and codes | Atomic counters | **Fail closed**, 503 |
| Sessions | Rolling TTL | Login unavailable until it returns |
| Provider settings | Pub/sub plus reload on reconnect | Last snapshot stays in use |

Tenant-wide invalidation uses `SCAN` in batches and never `KEYS`, because `KEYS` blocks Redis for every tenant on a shared instance.

---

## 9. Queues and workers

```mermaid
flowchart LR
  subgraph Producers
    P1["Webhook route"]
    P2["Owner routes<br/>product save, training, broadcast"]
    P3["Worker re-enqueue<br/>next batch, quiet hours"]
  end
  subgraph Redis["Redis (BullMQ), one queue per kind of work"]
    Q1["inbound-message<br/>highest concurrency<br/>3 attempts, exponential backoff"]
    Q2["comment-event"]
    Q3["training-ingest"]
    Q4["product-index<br/>most attempts, longest backoff"]
    Q5["broadcast-send<br/>1 attempt"]
    Q6["followup-send<br/>1 attempt"]
    Q7["product-import and site-scrape<br/>queues exist, no consumer yet"]
  end
  subgraph Workers["Worker wrapper around every handler"]
    direction TB
    X1["assertTenantScoped on the payload"] -->|"missing"| X1x["UnrecoverableError, no retry"]
    X1 --> X2["bind logger to tenant, job, attempt"]
    X2 --> X3["run the handler"]
    X3 -->|"ok"| X4["log duration"]
    X3 -->|"throws"| X5["classifyFailure"]
    X5 -->|"stop"| X6["UnrecoverableError"]
    X5 -->|"retry"| X7["rethrow, BullMQ applies backoff"]
  end
  P1 --> Q1
  P1 --> Q2
  P2 --> Q3
  P2 --> Q4
  P2 --> Q5
  P3 --> Q5
  P3 --> Q6
  Q1 --> X1
  Q2 --> X1
  Q3 --> X1
  Q4 --> X1
  Q5 --> X1
  Q6 --> X1
```

Design choices behind this:

- **One queue per kind of work, not per tenant.** Isolation comes from the tenant id on the payload and the query guards.
- **A job that must not run twice gets one attempt.** Broadcast and follow-up messages are customer-visible. They resume themselves from a recipient cursor, and quiet hours re-enqueue a fresh delayed job instead of spending an attempt.
- **Trimmed retention.** BullMQ keeps the whole payload, so completed jobs are removed after an hour. Failed jobs stay for a day for the admin log page, still bounded.
- **Workers are never started at import time.** The API, the tests and the worker process all import the same modules, and only some of them should consume.
- **Registering two handlers on one queue fails at boot**, because jobs would split unpredictably.
- **Shutdown waits for the job in flight**, then closes queues, then connections.

---

## 10. How the owner manages the shop

```mermaid
flowchart TD
  SU["Sign up<br/>email code, Argon2id password"] --> PEND{"Workspace activated?"}
  PEND -- no --> BILL["Billing only<br/>choose a plan, pay, wait for review"]
  BILL --> STAFF["Staff approve, see flow 12"]
  STAFF --> PEND
  PEND -- yes --> ONB["Onboarding<br/>guided interview builds the first bot settings"]

  ONB --> CONN["Connect channels"]
  subgraph Ch["Channels"]
    direction LR
    CM["Meta OAuth<br/>Messenger, Instagram, comments"] --> CS["Credentials stored AES-256-GCM,<br/>masked previews only"]
    CW["WhatsApp Business"] --> CS
    CT["Telegram link<br/>owner notifications"]
    CWC["Web chat widget<br/>site key"]
  end
  CONN --> Ch

  ONB --> CAT["Catalog<br/>products, media, CSV import, SKU unique per shop"]
  CAT --> IDX["Photo indexing, flow 6"]

  ONB --> TR["Bot training"]
  subgraph T["Training"]
    direction LR
    TF["FAQs"] --> TB["Budgeted into the prompt"]
    TR2["Rules do, dont, memory"] --> TB
    TS["Uploaded documents and crawled pages"] --> TI["training-ingest job<br/>extract, chunk, embed, store"]
  end
  TR --> T

  ONB --> BS["Bot settings<br/>tone, language behaviour, hours, handoff triggers, on or off"]
  BS --> V["Versioned, so a change is traceable"]

  Ch --> OPS
  CAT --> OPS
  T --> OPS
  BS --> OPS
  subgraph OPS["Day to day"]
    direction LR
    IN["Inbox<br/>reply, assign, take over, turn AI back on"]
    OR["Orders<br/>from chat and manual"]
    CU["Customers<br/>tags, notes, history"]
    CM2["Comments<br/>moderation rules"]
    BR["Broadcasts and follow-ups<br/>quiet hours, one attempt"]
    TK["Tickets"]
    AN["Dashboard and analytics<br/>cached rollups"]
  end
  OPS --> WAL["Wallet and usage<br/>balance, top-up, meters"]
```

Each box is a tenant route behind the gates in flow 2. None of them accept a tenant id from the browser.

---

## 11. How platform staff manage everything

```mermaid
flowchart TD
  L["Staff login<br/>separate session identity"] --> SC["Scopes from a server-owned catalog<br/>grouped: workspace, tickets, ai, channels, system"]
  SC --> NAV["Console navigation<br/>counts for pending work"]

  subgraph WS["Workspace group"]
    direction TB
    W1["Customers<br/>search across tenants, activate a free-plan signup"]
    W2["Subscriptions and payments<br/>pending verification queue"]
    W3["Plans and plan features<br/>feature keys, quotas"]
    W4["Payment methods<br/>accepted accounts, insert-only reconcile"]
  end
  subgraph MD["Moderation and support"]
    direction TB
    M1["Flagged conversations<br/>blocked replies waiting for review"]
    M2["Conversations and comments<br/>read-only cross-tenant view"]
    M3["Tickets"]
    M4["Announcements<br/>with read receipts"]
  end
  subgraph AIG["AI group"]
    direction TB
    A1["AI providers<br/>enable or disable a vendor"]
    A2["API costs and AI billing<br/>cost per call, cached savings"]
    A3["Usage<br/>by meter and by tenant"]
  end
  subgraph SY["System group"]
    direction TB
    S1["Team, roles, permissions<br/>grant only scopes you hold"]
    S2["Logs<br/>audit log and failed jobs"]
    S3["Settings<br/>platform settings"]
    S4["Queue depths"]
  end

  NAV --> WS
  NAV --> MD
  NAV --> AIG
  NAV --> SY

  A1 --> PUB["Save, then publish on the config channel"]
  PUB --> RELOAD["Every API and worker replica<br/>reloads its provider snapshot"]
  W1 --> X["Cross-tenant reads use one named opt-out<br/>so they can be found by search"]
  M1 --> X
  W2 --> AUD["Every decision writes an audit log row"]
  S1 --> AUD
  A1 --> AUD
```

Staff scope is enforced on the server for every route. A scope that is not in the catalog is rejected when a role is saved. Sensitive scopes are marked, and a staff member can only grant scopes they hold.

---

## 12. Money: quota, wallet and payment approval

### Where money is checked and written in a reply

```mermaid
flowchart LR
  A["Reply requested"] --> B["Wallet gate<br/>spendable balance above zero?"]
  B -- no --> B1["Busy notice"]
  B -- yes --> C["Claim quota<br/>conditional update on the inbound message"]
  C -- "plan meter exhausted" --> C1["Release the claim, notice"]
  C -- claimed --> D["Paid calls happen"]
  D --> E["One AiCallLog row per call<br/>tokens, cached tokens, latency, cost, null if unmeasured"]
  E --> F["Wallet charge<br/>cost plus markup, idempotency key per reply"]
  F --> G["Ledger entry<br/>unique idempotency key"]
```

Quota counters are atomic conditional increments keyed by billing period, always read from MongoDB, with lazy rollover and no cron. `null` means unlimited and `0` means none.

### Paying for a plan, and approval

```mermaid
sequenceDiagram
  autonumber
  actor T as Shop owner
  participant B as Billing route
  participant D as MongoDB
  participant TG as Telegram bot
  actor S as Staff
  participant A as Staff approval route
  T->>B: choose a plan, pay to the platform account, submit a transaction id
  B->>D: create a payment as pending verification
  D-->>B: the transaction id guard rejects a reused id
  B-->>TG: notify staff, with approve and reject buttons
  alt approve in the console
    S->>A: approve the payment
  else approve from Telegram
    S->>TG: tap approve
    TG->>A: callback, secret header checked, sender must be on the allow-list
  end
  A->>D: mark paid, credit once, activate the workspace or extend the plan
  A->>D: audit log row with the actor
  A-->>T: workspace unlocked
```

Payment and plan status change only through backend logic. The browser cannot set them, and one transaction id can credit only once.
