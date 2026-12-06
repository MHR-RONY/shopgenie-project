# Security and engineering process

## Security model

| Area | What the code does |
|---|---|
| Meta webhook | HMAC-SHA256 over the raw bytes, constant-time compare, only the `sha256=` form accepted, fails closed when the secret is unset. The verify handshake also compares in constant time. The failure reason is logged and never returned. |
| Telegram webhook | Constant-time check of the secret header, fails closed. Real authorisation is an allow-list of staff ids, kept as strings because Telegram ids can exceed the safe integer range. Callback data is parsed strictly. |
| Channel credentials | AES-256-GCM with a random nonce and a version prefix for key rotation. The API refuses to write when the key is missing, so there is no plaintext fallback. Tampering fails hard. The field is `select: false`, and responses carry masked previews only. |
| Sessions | httpOnly cookie, `Secure` in production, rolling, stored in Redis. The session id is regenerated on login and sign-up, which prevents fixation. A tenant identity and a staff identity never share one session. |
| Passwords | Argon2id at the OWASP minimum cost. A dummy verification burns the same CPU when no account matches, and the login answer is generic. |
| One-time codes | Six digits, stored as an HMAC. Attempts are counted with an atomic Redis `INCR` before the comparison, codes are single-use, the expiry is checked twice, and a Redis fault fails closed. |
| Account recovery | Email is unique per tenant, so a reset issues one code per matching account. The code entered selects the account, and the response is always generic. |
| Staff scopes | Scope names come from a server-owned catalog. Unknown scopes are rejected. Every admin route states its scope. The UI is not trusted. |
| Tenant isolation | Four layers (session scope, forbidden client keys, the Mongoose plugin, a greppable opt-out). See [`architecture.md`](../architecture.md). |
| SSRF guard | Server-side fetches check the scheme, the port, the resolved addresses, redirects and size. |
| Log redaction | Authorisation and cookie headers, the Meta signature, passwords, tokens and keys are redacted. Customer message text is redacted too, because chat content is personal data. The log records that a message was processed, not what it said. |
| Prompt injection | Retrieved passages and the customer's message are fenced as data in the user message, and the moderation step blocks replies that leak prompt structure. |
| CSV injection | A leading apostrophe is added to cells that start with `=`, `+`, `-`, `@`, tab or carriage return. |
| Environment | Zod validates the environment at boot and exits with the list of problems. Blank counts as unset. |
| Payments | Status changes happen only in backend logic. One transaction id can credit once, and a staff approval is audited. |

## Data honesty

If a value is unknown, the code stores `null` and an availability flag. It never invents `0`, `""` or `false`. This matters most in usage and cost data, where a made-up zero reads as a free call.

## Engineering process

- **Typed everywhere.** Strict TypeScript, no `any`, explicit types on exported functions, `unknown` plus narrowing at boundaries.
- **A pure core.** Pricing of tokens, prompt building, retry and cache keys are pure functions, so they test without a database.
- **Errors by class.** Code throws typed errors. A test reads the server's code list and the client's union and fails if they diverge.
- **Tests that match the risk.** Full coverage for money, auth, tenant isolation, quota, webhook signatures, one-time codes, rate-limit fail-closed, provider fallback, and the full webhook-to-reply and sign-up-to-approval flows. Lighter coverage for read-only endpoints. Every bug fix gets a regression test. The suite has over 200 test files and runs serially against an in-memory MongoDB, because a shared environment would leak between files.
- **Live checks are separate.** Tests that call real vendors are gated behind an environment flag and skip themselves when a key is missing. A plain run is hermetic.
- **A rule for prompt changes.** A change to a prompt or a directive needs a before and after run against the real builder and provider on a fixed set of messages, with automatic checks, then a read of the replies. A judgement call is not enough.
- **No comments, by decision.** The codebase uses names and structure instead of comments. Limits and workarounds go in per-module notes that name the file and function. (The samples here keep their headers, because they are excerpts.)
- **Docs drift, code wins.** The project keeps long audit notes, and some claims in older notes are wrong. The rule is to verify against the code before acting on a note.
- **Small commits.** One-line messages, with no tool trailers.
