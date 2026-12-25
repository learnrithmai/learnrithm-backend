# Learnrithm AI for Developers: design

Date: 2026-12-25 · Partner-facing guide: [`docs/developer-api/README.md`](../../developer-api/README.md)

## What it is

An API other edtech apps call from their servers to put the Kito tutor in
their product, plus a drop-in chat widget and an npm client (`sdk/learnrithm`).
Partners see their tokens, cost, request logs and per-student usage, and can
buy API credits. Ads are out of scope for now; the widget keeps an empty
`#ad-slot` for them.

## Shape

- Router `src/routes/developers/index.ts`, mounted in `server.ts` next to the
  MCP router (before global CORS, origin filter and per-IP limiter). It sends
  no CORS headers.
- Logic in `src/services/developerApi/`:
  `store.ts` + `collections.ts` (data), `keys.ts` (keys and session tokens),
  `guard.ts` (rate limits, caps, alerts), `chat.ts` (prompt, validation,
  settlement), `billing.ts` (Paystack and Polar top-ups), `widget.ts`,
  `agentGuide.ts`, `config.ts`.
- Auth `src/middleware/auth/developerApiAuth.ts`.

## Public address

Developers call `https://api.learnrithm.com` (`gateway/worker.mjs`), a thin
Worker bound to the backend Worker. It forwards `/v1/*`, `/dashboard/*`,
`/widget*`, `/llms.txt`, `/demo` and `/billing/*` to `/developers/*` and
answers 404 for everything else, so the learner app's routes and
`/developers/admin` are not reachable from that hostname.

## Storage

MongoDB collections prefixed `devapi_`, reached with `prisma.$runCommandRaw`.
Nothing is added to `prisma/schema.prisma` (shared with web and mobile).
String `_id`s, millisecond timestamps, money as integer micro-dollars.
Counters use atomic `findAndModify` upserts. Request logs are pruned after 30 days.

## Security decisions

| Risk | Control |
|---|---|
| Leaked key resold or run up | Per-student, per-partner and global daily caps; per-key rate limit; concurrency ceiling; input/output size limits; credits accounts stop at zero |
| Key in a browser | Secret keys with an `Origin` header are refused; browsers get a one-hour, one-student session token only |
| Key at rest | SHA-256 only; shown once; prefix + checksum for leak scanners; optional expiry; revocation ends its sessions |
| Key guessing | Per-IP failed-attempt lockout with a Telegram alert |
| Cross-partner data | Every read is filtered by the authenticated partner id |
| Prompt games | No `system` role from callers; context is quoted as reference; the prompt holds no secrets or permissions; no tools |
| Widget framing / XSS | CSP `frame-ancestors` per partner; `script-src 'self'`; `textContent` only |
| Payment tampering | Credit only what the provider reports paid, matched to our pending row (Paystack) or order metadata (Polar); ledger id = payment reference, so retries never double-credit |
| Blast radius | Separate route tree, limiter and token type from the learner app; `DEVELOPER_API_ENABLED=false` switches it all off |

## Billing

`billingMode: free` (we cover cost, bounded by caps) or `credits` (each request
is charged from a USD balance; 402 at zero). Prices are per 1M tokens from
`DEVELOPER_API_PRICE_INPUT_PER_M` / `_OUTPUT_PER_M`. Partners in Africa fund
through Paystack (naira at `DEVELOPER_CREDITS_NGN_PER_USD`), everyone else
through Polar (`DEVELOPER_CREDITS_POLAR_PRODUCT_ID`, ad-hoc fixed price).

## Not built yet

Self-serve dashboard (separate repo; will need its own login and key
management endpoints), ads in the widget, content moderation on inputs,
registration with GitHub secret scanning, publishing `learnrithm` to npm.
