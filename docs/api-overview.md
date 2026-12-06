# API overview

Method families and purpose only. No request or response bodies. All routes are under `/api`.

Access levels: **Public**, **Tenant** (signed-in shop owner or team member, workspace activated), **Account** (signed in, may still be pending activation), **Staff** (platform staff, with a named scope).

Errors use one shape with a stable code and, for validation, a field map. The client's error union mirrors the server's code list, and a test fails if the two drift.

## Webhooks

| Route | Access | Purpose |
|---|---|---|
| `/webhooks` (Meta) | Signed | Receive Messenger, Instagram, WhatsApp and comment events. Raw body, signature checked, answered at once, processed from the queue |
| `/webhooks` (Telegram) | Secret header | Staff approve or reject a payment from Telegram |

## Account and onboarding

| Mount | Access | Purpose |
|---|---|---|
| `/auth` routes | Public | Sign-up with an email code, login, logout, password recovery |
| `/onboarding` | Tenant | Guided setup of the shop and the bot |
| `/security` | Tenant | Security settings of the workspace |
| `/billing` routes | Account | Plan, invoices, wallet, top-ups, payment submission. Reachable while activation is pending |
| `/support` routes | Account | Support centre |
| `/nav` | Tenant | Sidebar counts |

## Shop features (Tenant)

| Mount | Purpose |
|---|---|
| `/products` | Catalog: list, create, edit, import, media |
| `/orders` | Orders taken in chat and in the dashboard |
| `/customers` | Customers and their history |
| `/inbox` | Shared inbox, assignment, attachments, human handoff |
| `/comments` | Page comment moderation: classify, hide, delete, rule-based reply |
| `/broadcasts`, `/automations` | Outbound campaigns and automation definitions |
| `/tickets`, `/notifications` | Support tickets and in-app notices |
| `/dashboard`, `/analytics` | Reporting |
| `/bot-settings`, `/bot-training` | Tone, FAQs, rules, uploaded sources and URLs for training |
| `/channels`, `/channels/meta/oauth`, `/channels/telegram` | Connect Meta pages and a Telegram owner link |
| `/integrations` | Store integrations |

## Staff console (`/admin/*`, Staff)

Each router declares the scope it needs, and `requireScope` enforces it on the server.

| Mount | Purpose |
|---|---|
| `/admin` auth and overview | Staff login and the landing numbers |
| `/admin/customers`, `/conversations`, `/comments`, `/flagged`, `/tickets` | Cross-tenant support and moderation |
| `/admin/subscriptions`, `/payments`, `/payment-methods`, `/plans` | Approve payments, manage plans and the accepted payment methods |
| `/admin/ai-providers`, `/admin/ai-billing`, `/admin/api-costs`, `/admin/usage` | Provider switches, AI cost reporting, usage by meter |
| `/admin/channels`, `/admin/setup` | Channel health and platform setup |
| `/admin/team`, `/roles`, `/permissions` | Staff accounts, roles and scopes |
| `/admin/logs`, `/announcements`, `/settings` | Audit log, announcements, platform settings |
| `/admin/nav` | Console counts |

## Health

| Route | Access | Purpose |
|---|---|---|
| `/health` | Public | The process is up |
| `/ready` | Public | The dependencies are reachable. Answers 503 when MongoDB is not |
