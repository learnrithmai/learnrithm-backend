# TikTok Events API — Fix & Full Event Wiring Design

**Date:** 2026-09-04
**Status:** Approved by Peter (design + Meta phone fix)
**Scope:** `backend/` only. Mobile client untouched.

## Problem

Two independent failures make the existing TikTok conversion tracking non-functional:

1. **Wrong payload generation.** `src/services/adTracking/tiktokEventsService.ts` builds a
   legacy Events API **1.0** body — `pixel_code` at top level, ISO-string `timestamp`,
   no `data[]` array, `user.phone_number`, `context` wrapper — and POSTs it to the
   v1.3 `/open_api/v1.3/event/track/` endpoint, where `event_source`,
   `event_source_id`, and `data` are **Required**. Every event ever sent was rejected
   by TikTok (`code !== 0`), logged, and swallowed.
2. **Placeholder credentials.** `.env:62-63` has `your_pixel_id` / `your_access_token`;
   the service silently skips when creds are missing. Prod secrets were never set on
   the Cloudflare Worker (the container forwarder `cloudflare/container.ts:50` already
   lists both names — only the wrangler secrets are missing).

Side finding (same bug family): `metaCapiService.ts` hashes phone numbers with
`toLowerCase().trim()` instead of E.164 normalization, so Meta phone matching is also
broken for any formatted number.

## Verified correct payload (Events API 2.0 shape on v1.3 endpoint)

```jsonc
POST https://business-api.tiktok.com/open_api/v1.3/event/track/
Headers: { "Access-Token": "<token>", "Content-Type": "application/json" }

{
  "event_source": "web",                       // required, only "web" for pixels
  "event_source_id": "D6F009RC77UF9N4T8T5G",   // required = pixel code
  "data": [{
    "event": "CompletePayment",
    "event_time": 1759000000,                  // int, UNIX SECONDS, UTC
    "event_id": "<orderId>",                   // dedup key (source_id+event_id+event)
    "user": {
      "email":       "<sha256(trim+lowercase)>",
      "phone":       "<sha256(E.164)>",        // field is "phone", NOT "phone_number"
      "external_id": "<sha256(userId)>",
      "ip":          "<raw unhashed>",
      "user_agent":  "<raw unhashed>"
    },
    "page": { "url": "https://app.learnrithm.com/..." },  // required
    "properties": {
      "currency": "USD",
      "value": 89.99,                          // number, NOT string
      "order_id": "...",
      "content_type": "product",
      "contents": [{ "content_id": "...", "content_name": "...", "quantity": 1, "price": 89.99 }]
    }
  }],
  "test_event_code": "<optional, from TIKTOK_TEST_EVENT_CODE env>"  // remove before prod
}
```

Success = HTTP 200 + `{"code": 0}`. TikTok returns 200 even for validation errors, so
the existing `result.code !== 0` check is the right pattern and stays.

Sources: official setup guide `business-api.tiktok.com/portal/docs/setup-guide-for-web/v1.3`,
verify-events doc, live endpoint probe (40104 envelope on missing token).

## Changes

### 1. Rewrite `tiktokEventsService.ts` payload builder (keep architecture)

- New exported helper `normalizePhoneE164()` — strip spaces/dashes/parens/dots; keep
  leading `+`; US-style 10-digit → `+1` prefix. Best-effort: unparseable input is
  dropped (undefined) rather than hashed into garbage.
- `hashEmail()` = sha256(trim+lowercase); `hashPhone()` = sha256(E.164); `hashExternalId()`
  = sha256(trim).
- Build the 2.0 shape above. `page.url` falls back to `CLIENT_URL` (`https://app.learnrithm.com`
  in prod; `SERVER_URL` is the API host and must NOT be used), with a screen path
  appended where the call site knows it (e.g. `/course/<id>`).
- `value: number` end-to-end (fix dispatcher's `String(amount)` at
  `unifiedEventDispatcher.ts:81,155,225`). For non-commerce events (`Search`,
  `ViewContent`) `value`/`currency`/`orderId` are **omitted** from `properties`; for
  `AddToCart` they are included only when paywall product context is available (see
  the AddToCart note in Section 2). The 2.0 builder takes them as optional; `event_id`
  then comes from an explicit `eventId` field (caller-supplied, deterministic where
  possible) instead of an orderId.
- Extend `TikTokEventPayload` with optional `contentName`, `contentId`, `searchString`,
  `url`, `eventId`, `ttclid`.
- Add `START_TRIAL` to `TIKTOK_EVENTS`. Keep `DOWNLOAD` removed **by deleting the
  TikTok leg of `dispatchDownloadEvent` only** (`unifiedEventDispatcher.ts:226` — the
  Meta Lead and X legs stay; deleting the constant outright would dangle a live
  reference, and the tsup/esbuild build does not type-check so it would fail silently
  at runtime).

### 2. Event wiring — 7 events with a real app surface

| TikTok event | Trigger | Call site | Identity available |
|---|---|---|---|
| `CompletePayment` | RC webhook INITIAL_PURCHASE / RENEWAL / etc. | `revenuecat.ts:382` (exists; gets numeric value) | user from DB; no IP/UA (webhook) — OK |
| `CompleteRegistration` | signup | `auth-controller.ts:243` (exists; **add `req.metadata.ip/userAgent`**) + **new**: `googleAuthController.ts:130,483`, `oauth-controller.ts:139,760` | full |
| `StartTrial` | RC `INITIAL_PURCHASE` where `product_id` includes "trial" | new branch beside `revenuecat.ts:399` | user from DB |
| `InitiateCheckout` | Polar or Paystack checkout session created | `payment-controller.ts:65,163` | full (`frontendSessionAuth` + `attachMetadata`) |
| `AddToCart` | paywall impression (purchase intent signal) | `revenuecat.ts:507` `PAYWALL_IMPRESSION` case | user from DB; IP = RevenueCat's — omit IP |
| `Search` | topic submitted for AI course generation | `ai-controller.ts` `generate-topics` (~`:195`) | full |
| `ViewContent` | course opened | `course-controller.ts:404` GET `/course/:id` | full |

**Trial vs purchase:** when `isTrial` (already computed at `revenuecat.ts:399`), send
`StartTrial` **instead of** `CompletePayment` — an RC trial `INITIAL_PURCHASE` reports
`price_in_purchased_currency = 0`, so sending both would log a $0 conversion and
double-fire the same purchase intent. Conversion (`CompletePayment`) fires on
`TRIAL_CONVERSION` / paid `INITIAL_PURCHASE` / `RENEWAL`. `value` for `AddToCart`
comes from `extractPriceFromProductId(product_id)` when a paywall product context is
available in the webhook payload, **with `currency: 'USD'` alongside it** (TikTok
expects value+currency together); with no product context both fields are omitted
entirely (intent signal, not commerce).

**Pre-verification signups (`oauth-controller.ts:911` `handleAppleWithPrivateEmail`):**
this fourth user-creation path creates *unverified* users and is skipped deliberately:
new call sites count OAuth users at creation because Google/Apple signups have no
separate verification step, while Apple *private-email relay* signups pending
verification are excluded until the existing `auth-controller.ts:243` behavior is
revisited. Note: `auth-controller.ts:243` itself fires for all email signups including
unverified ones (the dispatch is not gated on verification) — that existing behavior
is left as-is for now. If product later wants registration counted uniformly
regardless of verification, wire all paths in a separate change.

Skipped (documented reasons): `AddToWishlist` (bookmarks are AsyncStorage-only,
never reach backend), `AddPaymentInfo` (no distinct step), `PlaceAnOrder` (order ==
payment in IAP; TikTok: use only when they differ), `Download` (app-source event,
invalid for web source).

Non-goals: client-side pixel, ttclid/ttp capture from deep links (no ttclid plumbing
exists today; revisit when TikTok campaigns run with click IDs).

### 3. Dispatcher additions (`unifiedEventDispatcher.ts`)

- Fix numeric `value` on existing dispatchers.
- Add 5 new dispatchers, **TikTok-only** (Meta and X reporting must not silently gain
  new traffic — that changes their ad-platform optimization; revisit deliberately,
  not as a side effect): `dispatchStartTrialEvent`, `dispatchInitiateCheckoutEvent`,
  `dispatchViewContentEvent`, `dispatchSearchEvent`, `dispatchAddToCartEvent`. Same
  non-blocking pattern, but each wraps only `sendTikTokEvent`.
- `AddToCart` fires **at most once per user per 24h** (in-memory `Map<userId, timestamp>`
  rate-guard in the dispatcher — single-instance deployment makes this sound; the
  container is intentionally `max_instances: 1`). `event_id` =
  `paywall_<userId>_<ISO-date>` so same-day repeats dedup even across restarts.

### 4. Meta CAPI phone fix (~10 lines, `metaCapiService.ts`)

Reuse `normalizePhoneE164` (export from a shared `adTracking/pii.ts` so both services
import it). Meta has the same E.164 requirement.

### 5. Config & deploy

- Local `.env`: set `TIKTOK_PIXEL_ID=D6F009RC77UF9N4T8T5G`, real token (provided
  out-of-band), optional `TIKTOK_TEST_EVENT_CODE` for validation.
- Prod: `wrangler secret put TIKTOK_PIXEL_ID` + `wrangler secret put TIKTOK_ACCESS_TOKEN`
  (forwarding already wired in `cloudflare/container.ts:50`). Local wrangler CLI is
  currently broken (workerd platform mismatch) — run from a fresh `npx wrangler` or
  fix the platform binary; if still blocked, give Peter the two commands to run.
- `.env.example`: document `TIKTOK_TEST_EVENT_CODE`.

### 6. Testing

- Unit (`tests/`): payload shape (top-level keys), `event_time` is unix seconds,
  E.164 normalization table (formatted US/intl/already-E.164/garbage), hashing rules,
  numeric value, `phone` field name, optional test_event_code passthrough, trial
  branch (StartTrial sent, CompletePayment not, when `isTrial`), AddToCart 24h
  rate-guard and deterministic event_id, optional value/currency omission for
  non-commerce events.
- Existing suite must stay green (733 backend tests).
- E2E validation (local run — `TIKTOK_TEST_EVENT_CODE` is not in `FORWARD_ENV`, so
  test-event validation happens from a local dev server against the real API): fire
  one `ViewContent` test event, confirm it appears in TikTok Events Manager →
  Payload Helper, then remove the code. Prod verification after
  `wrangler secret put`: watch Events Manager for live `CompletePayment` /
  `CompleteRegistration`.

## Error handling

Unchanged philosophy: tracking is fire-and-forget, `Promise.allSettled`-parallel,
failures logged and swallowed. New call sites follow the existing
`.catch(err => log)` non-blocking pattern. Missing creds → single warn + skip
(keeps dev/test quiet).

## Files touched

| File | Change |
|---|---|
| `src/services/adTracking/tiktokEventsService.ts` | rewrite payload builder, E.164, new event consts |
| `src/services/adTracking/pii.ts` (new) | shared `normalizePhoneE164`, hash helpers |
| `src/services/adTracking/metaCapiService.ts` | use shared E.164 phone hashing |
| `src/services/adTracking/unifiedEventDispatcher.ts` | numeric value; 5 new TikTok-only dispatchers; AddToCart 24h guard; drop TikTok leg of `dispatchDownloadEvent` |
| `src/controllers/auth-controller.ts` | pass real ip/UA (comment there is wrong) |
| `src/controllers/googleAuthController.ts` (x2), `src/controllers/oauth-controller.ts` (x2) | fire `dispatchRegistrationEvent` after user creation |
| `src/routes/webhooks/revenuecat.ts` | numeric value, StartTrial branch, AddToCart on PAYWALL_IMPRESSION |
| `src/controllers/payment-controller.ts` | InitiateCheckout on checkout creation |
| `src/controllers/ai-controller.ts` | Search on generate-topics |
| `src/controllers/course-controller.ts` | ViewContent on GET /course/:id |
| `.env`, `.env.example` | real creds + test-event-code docs |
| `tests/` | new unit tests for the above |
