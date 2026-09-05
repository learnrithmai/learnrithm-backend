# TikTok Events API Fix & Full Event Wiring — Implementation Plan

> **For agentic workers:** REQUIRED: Use superpowers:subagent-driven-development (if subagents available) or superpowers:executing-plans to implement this plan. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix the broken TikTok Events API integration (wrong payload generation + placeholder credentials) and wire 7 server-side conversion events with real app surfaces.

> **STATUS: EXECUTED 2026-09-04.** All tasks complete. Post-execution notes:
> - Task 10 Step 2/4 corrections applied: use `npx vitest run --exclude '**/.worktrees/**'` (not `npm test`), and the smoke script imports via `pathToFileURL(process.cwd() + '/dist/...')` (relative dynamic import resolves against /tmp, not cwd). Smoke test PASSED live: `ViewContent` → `{"success":true}`.
> - Task 6 trial amount note: `purchaseAmount` uses `price_in_purchased_currency || extractPriceFromProductId(...) || 9.99` — for a $0 trial the fallbacks fire, so `dispatchStartTrialEvent` receives price-book value (9.99/79.99), not 0. Accepted deliberately: StartTrial carrying the eventual plan price is more useful for TikTok VBO than 0.
> - Task 9 anchors were already applied when this plan was reviewed (env files contain real values).
> - The access token in this document was pasted in chat — rotate after Events Manager validation.

**Architecture:** Rewrite the payload builder in `tiktokEventsService.ts` to the Events API 2.0 shape, extract shared PII hashing (incl. E.164 phone normalization) into `adTracking/pii.ts`, add 5 new TikTok-only dispatchers to `unifiedEventDispatcher.ts`, and wire new call sites in controllers/webhooks. All tracking stays fire-and-forget (`.catch` swallow pattern).

**Tech Stack:** Express + TypeScript (tsup/esbuild build — no type-check at build, so tsc must be run manually), Vitest (globals: true, node env, `tests/setup.ts`), Prisma, deployed as Cloudflare Container (secrets via `wrangler secret put`, forwarded by `cloudflare/container.ts:50`).

**Spec:** `docs/superpowers/specs/2026-09-04-tiktok-events-api-design.md`

**Key facts for the implementer:**
- `req.metadata = { time, ip, userAgent }` is attached globally (`src/middleware/attachMetadata.ts:36`, registered `server.ts:106`). The declaration lives in `attachMetadata.ts` itself (`declare module "express-serve-static-core"`).
- `req.user` is the full Prisma User (has `id`, `email`, `phoneNumber`) behind `frontendSessionAuth`.
- **No git commits** — this user's rule. Skip every "Commit" step in this plan; leave changes in the working tree. (Steps kept for skill compliance; mark them N/A.)
- Tests: `npx vitest run tests/services/adTracking/…` (project uses `npm test` = `vitest`; always pass `run` to avoid watch mode).
- The `.env` file has lines with leading spaces (formatting quirk) — preserve exact surroundings when editing.
- Verify type-safety with `npx tsc --noEmit` after each task (tsup does NOT type-check).

---

## Chunk 1: Core service rewrite (pii.ts + tiktokEventsService.ts + tests)

### Task 1: Shared PII helpers — `src/services/adTracking/pii.ts`

**Files:**
- Create: `src/services/adTracking/pii.ts`
- Test: `tests/services/adTracking/pii.test.ts`

- [ ] **Step 1: Write the failing test**

```typescript
// tests/services/adTracking/pii.test.ts
import { describe, it, expect } from 'vitest';
import {
  normalizePhoneE164,
  hashEmail,
  hashPhone,
  hashExternalId,
} from '@/services/adTracking/pii';
import crypto from 'crypto';

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

describe('normalizePhoneE164', () => {
  it('normalizes formatted US numbers', () => {
    expect(normalizePhoneE164('(+1) 213-373-4253')).toBe('+12133734253');
    expect(normalizePhoneE164('(213) 373.4253')).toBe('+12133734253');
    expect(normalizePhoneE164('213 373 4253')).toBe('+12133734253');
  });
  it('keeps already-E.164 numbers intact', () => {
    expect(normalizePhoneE164('+12133734253')).toBe('+12133734253');
    expect(normalizePhoneE164('+44 20 7946 0958')).toBe('+442079460958');
  });
  it('returns undefined for unparseable input', () => {
    expect(normalizePhoneE164('not-a-phone')).toBeUndefined();
    expect(normalizePhoneE164('')).toBeUndefined();
    expect(normalizePhoneE164(undefined)).toBeUndefined();
    expect(normalizePhoneE164('123')).toBeUndefined(); // too short
  });
  it('does NOT lowercase or otherwise mangle digits', () => {
    expect(normalizePhoneE164('+1 (213) 373-4253')).toBe('+12133734253');
  });
});

describe('hash helpers', () => {
  it('hashEmail: sha256 of trimmed+lowercased email', () => {
    expect(hashEmail('  Peter@Example.COM ')).toBe(sha256('peter@example.com'));
  });
  it('hashEmail: undefined in, undefined out', () => {
    expect(hashEmail(undefined)).toBeUndefined();
  });
  it('hashPhone: sha256 of E.164 form, not lowercase', () => {
    expect(hashPhone('(+1) 213-373-4253')).toBe(sha256('+12133734253'));
    expect(hashPhone('garbage')).toBeUndefined(); // unparseable → dropped, not hashed
  });
  it('hashExternalId: sha256 of trimmed id', () => {
    expect(hashExternalId(' abc123 ')).toBe(sha256('abc123'));
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/services/adTracking/pii.test.ts`
Expected: FAIL — `Failed to resolve import "@/services/adTracking/pii"` (module doesn't exist).

- [ ] **Step 3: Write minimal implementation**

```typescript
// src/services/adTracking/pii.ts
/**
 * Shared PII normalization + hashing for ad-platform Conversion APIs.
 *
 * Both TikTok Events API 2.0 and Meta CAPI require SHA-256 hashing of
 * user identifiers, but each field has its own normalization rule:
 *  - email: trim + lowercase
 *  - phone: E.164 (e.g. "+12133734253") — NOT lowercase/trim
 *  - external_id: trim (case preserved; caller IDs are case-sensitive)
 * Hashing an un-normalized value produces a hash the platform can never
 * match, silently killing attribution.
 */
import crypto from 'crypto';

const sha256 = (value: string): string =>
  crypto.createHash('sha256').update(value).digest('hex');

/**
 * Best-effort E.164 normalization.
 * - Strips spaces, dashes, dots, parens.
 * - Keeps a leading "+".
 * - 10 plain digits are treated as US → "+1" prefix.
 * - Anything that isn't 11–15 digits (with optional leading +) is dropped
 *   (returns undefined) rather than hashed into garbage.
 */
export function normalizePhoneE164(raw: string | undefined | null): string | undefined {
  if (!raw) return undefined;
  const stripped = raw.replace(/[\s().-]/g, '');
  const hasPlus = stripped.startsWith('+');
  const digits = stripped.replace(/\+/g, '');
  if (!/^\d+$/.test(digits)) return undefined;
  let e164: string;
  if (hasPlus) {
    e164 = `+${digits}`;
  } else if (digits.length === 10) {
    e164 = `+1${digits}`; // assume US
  } else if (digits.length === 11 && digits.startsWith('1')) {
    e164 = `+${digits}`;
  } else {
    return undefined;
  }
  // E.164: max 15 digits after the +
  if (e164.length - 1 > 15 || e164.length - 1 < 11) return undefined;
  return e164;
}

/** SHA-256 of trimmed+lowercased email; undefined stays undefined. */
export function hashEmail(email: string | undefined | null): string | undefined {
  if (!email) return undefined;
  return sha256(email.trim().toLowerCase());
}

/** SHA-256 of E.164-normalized phone; unparseable input → undefined (dropped). */
export function hashPhone(phone: string | undefined | null): string | undefined {
  const e164 = normalizePhoneE164(phone);
  return e164 ? sha256(e164) : undefined;
}

/** SHA-256 of trimmed external id (case preserved). */
export function hashExternalId(id: string | undefined | null): string | undefined {
  if (!id) return undefined;
  return sha256(id.trim());
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run tests/services/adTracking/pii.test.ts`
Expected: PASS (all cases).

- [ ] **Step 5: Commit — N/A (no-git rule; leave in working tree)**

### Task 2: Rewrite `tiktokEventsService.ts` payload builder (2.0 shape)

**Files:**
- Modify: `src/services/adTracking/tiktokEventsService.ts` (full rewrite of payload section; keep exported names `sendTikTokEvent`, `TIKTOK_EVENTS`, response interface)
- Test: `tests/services/adTracking/tiktokEventsService.test.ts`

- [ ] **Step 1: Write the failing test**

```typescript
// tests/services/adTracking/tiktokEventsService.test.ts
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock fetch before importing the service
const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

const { sendTikTokEvent, TIKTOK_EVENTS } = await import('@/services/adTracking/tiktokEventsService');

describe('sendTikTokEvent (Events API 2.0 shape)', () => {
  const ORIGINAL_ENV = { ...process.env };
  beforeEach(() => {
    process.env.TIKTOK_PIXEL_ID = 'TEST_PIXEL';
    process.env.TIKTOK_ACCESS_TOKEN = 'TEST_TOKEN';
    fetchMock.mockReset();
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ code: 0, message: 'OK', request_id: 'r1' }),
    });
  });
  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it('sends the 2.0 envelope: event_source/event_source_id/data[]', async () => {
    await sendTikTokEvent({
      eventName: 'CompletePayment',
      value: 9.99,
      currency: 'USD',
      orderId: 'order_1',
      userEmail: 'Peter@Example.com',
      userId: 'user_1',
      userIp: '1.2.3.4',
      userAgent: 'jest-agent',
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://business-api.tiktok.com/open_api/v1.3/event/track/');
    expect(init.headers['Access-Token']).toBe('TEST_TOKEN');
    const body = JSON.parse(init.body);
    expect(body.event_source).toBe('web');
    expect(body.event_source_id).toBe('TEST_PIXEL');
    expect(Array.isArray(body.data)).toBe(true);
    expect(body.data).toHaveLength(1);
    // NO legacy fields anywhere
    expect(body.pixel_code).toBeUndefined();
    expect(body.data[0].timestamp).toBeUndefined();
    expect(body.data[0].context).toBeUndefined();
  });

  it('event_time is unix SECONDS (integer), not ISO string', async () => {
    const before = Math.floor(Date.now() / 1000);
    await sendTikTokEvent({ eventName: 'ViewContent', userId: 'u1', eventId: 'e1' });
    const after = Math.floor(Date.now() / 1000);
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.data[0].event_time).toBeGreaterThanOrEqual(before);
    expect(body.data[0].event_time).toBeLessThanOrEqual(after);
    expect(Number.isInteger(body.data[0].event_time)).toBe(true);
  });

  it('user block: phone field name, hashed email/external_id, raw ip/ua inside user', async () => {
    await sendTikTokEvent({
      eventName: 'CompletePayment',
      value: 1,
      currency: 'USD',
      orderId: 'o1',
      userEmail: 'peter@example.com',
      userPhone: '(+1) 213-373-4253',
      userId: 'user_1',
      userIp: '9.9.9.9',
      userAgent: 'ua-test',
    });
    const user = JSON.parse(fetchMock.mock.calls[0][1].body).data[0].user;
    expect(user.email).toMatch(/^[a-f0-9]{64}$/); // sha256 hex of peter@example.com
    expect(user.phone).toMatch(/^[a-f0-9]{64}$/);  // sha256 of +12133734253 — key present, NOT phone_number
    expect(user.phone_number).toBeUndefined();
    expect(user.external_id).toMatch(/^[a-f0-9]{64}$/);
    expect(user.ip).toBe('9.9.9.9');   // raw, unhashed
    expect(user.user_agent).toBe('ua-test');
  });

  it('page block present with url (CLIENT_URL-based)', async () => {
    process.env.CLIENT_URL = 'https://app.learnrithm.com';
    await sendTikTokEvent({ eventName: 'ViewContent', userId: 'u1', eventId: 'e1' });
    const page = JSON.parse(fetchMock.mock.calls[0][1].body).data[0].page;
    expect(page.url).toMatch(/^https:\/\/app\.learnrithm\.com/);
  });

  it('properties: numeric value, currency, order_id; commerce fields omitted for non-commerce events', async () => {
    await sendTikTokEvent({ eventName: 'CompletePayment', value: 9.99, currency: 'USD', orderId: 'o1', userId: 'u1' });
    let props = JSON.parse(fetchMock.mock.calls[0][1].body).data[0].properties;
    expect(props.value).toBe(9.99);
    expect(props.currency).toBe('USD');
    expect(props.order_id).toBe('o1');

    await sendTikTokEvent({ eventName: 'Search', userId: 'u1', eventId: 'e2', searchString: 'calculus' });
    props = JSON.parse(fetchMock.mock.calls[1][1].body).data[0].properties;
    expect(props.value).toBeUndefined();
    expect(props.currency).toBeUndefined();
    expect(props.search_string).toBe('calculus');
  });

  it('event_id falls back to orderId, then to generated id', async () => {
    await sendTikTokEvent({ eventName: 'CompletePayment', value: 1, currency: 'USD', orderId: 'o9', userId: 'u1' });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).data[0].event_id).toBe('o9');
    await sendTikTokEvent({ eventName: 'ViewContent', userId: 'u1', eventId: 'custom-evt' });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).data[0].event_id).toBe('custom-evt');
  });

  it('test_event_code passed through when env set', async () => {
    process.env.TIKTOK_TEST_EVENT_CODE = 'TEST123';
    await sendTikTokEvent({ eventName: 'ViewContent', userId: 'u1', eventId: 'e1' });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).test_event_code).toBe('TEST123');
    delete process.env.TIKTOK_TEST_EVENT_CODE;
  });

  it('returns {success:false} without calling fetch when creds missing', async () => {
    delete process.env.TIKTOK_PIXEL_ID;
    const result = await sendTikTokEvent({ eventName: 'ViewContent', userId: 'u1', eventId: 'e1' });
    expect(result.success).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('treats non-zero code as failure', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ code: 40001, message: 'Invalid pixel' }),
    });
    const result = await sendTikTokEvent({ eventName: 'ViewContent', userId: 'u1', eventId: 'e1' });
    expect(result.success).toBe(false);
  });

  it('TIKTOK_EVENTS includes START_TRIAL and omits DOWNLOAD', () => {
    expect(TIKTOK_EVENTS.START_TRIAL).toBe('StartTrial');
    expect((TIKTOK_EVENTS as Record<string, string>).DOWNLOAD).toBeUndefined();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/services/adTracking/tiktokEventsService.test.ts`
Expected: FAIL — current service sends legacy shape (`pixel_code` present, `event_source` missing), no `START_TRIAL`.

- [ ] **Step 3: Rewrite the service**

```typescript
// src/services/adTracking/tiktokEventsService.ts
/**
 * TikTok Events API Service (Events API 2.0 payload on the v1.3 endpoint)
 *
 * Server-side conversion tracking for TikTok. The payload MUST be the 2.0
 * shape — { event_source: "web", event_source_id, data: [...] } — the legacy
 * 1.0 /pixel/track/ body (pixel_code, ISO timestamp, context) is rejected
 * by /open_api/v1.3/event/track/.
 *
 * Docs: https://business-api.tiktok.com/portal/docs/setup-guide-for-web/v1.3
 */

import { hashEmail, hashPhone, hashExternalId } from './pii';

// Types
interface TikTokEventPayload {
  eventName: string;
  /** Numeric value. Omit for non-commerce events (Search, ViewContent). */
  value?: number;
  currency?: string;
  /** Commerce dedup/order id. Omit for non-commerce events. */
  orderId?: string;
  /** Explicit event_id when no orderId (deterministic where possible). */
  eventId?: string;
  userEmail?: string;
  userPhone?: string;
  userIp?: string;
  userAgent?: string;
  /** Internal user id — hashed as external_id. */
  userId?: string;
  appUserId?: string; // legacy alias for userId, kept for dispatcher compat
  contentName?: string;
  contentId?: string;
  searchString?: string;
  /** Page URL; defaults to CLIENT_URL-based screen path. */
  url?: string;
  ttclid?: string;
  testEventCode?: string;
}

interface TikTokEventsResponse {
  success: boolean;
  eventId?: string;
  error?: string;
}

const TIKTOK_EVENTS_API_URL = 'https://business-api.tiktok.com/open_api/v1.3/event/track/';

/**
 * Send one event to TikTok Events API (2.0 shape).
 */
export async function sendTikTokEvent(payload: TikTokEventPayload): Promise<TikTokEventsResponse> {
  try {
    const {
      eventName, value, currency, orderId, eventId,
      userEmail, userPhone, userIp, userAgent,
      userId, appUserId, contentName, contentId, searchString, url, ttclid,
      testEventCode,
    } = payload;

    const pixelCode = process.env.TIKTOK_PIXEL_ID;
    const accessToken = process.env.TIKTOK_ACCESS_TOKEN;

    if (!pixelCode || !accessToken) {
      console.warn('[TikTok Events] Missing credentials - skipping event send');
      return { success: false, error: 'Missing TIKTOK_PIXEL_ID or TIKTOK_ACCESS_TOKEN' };
    }

    const externalId = userId ?? appUserId;
    const resolvedEventId = eventId ?? orderId;
    if (!resolvedEventId) {
      // Every event needs an event_id for dedup; synthesize one.
      const synth = `evt_${externalId ?? 'anon'}_${Date.now()}`;
      payload.eventId = synth;
    }

    const pageUrl = url
      ?? `${process.env.CLIENT_URL || 'https://app.learnrithm.com'}`;

    // properties: commerce fields only when value/currency provided
    const properties: Record<string, unknown> = {
      content_type: 'product',
    };
    if (contentId) properties.content_id = contentId;
    if (contentName) properties.content_name = contentName;
    if (searchString) properties.search_string = searchString;
    if (value !== undefined) {
      properties.value = value; // number — TikTok rejects strings
      properties.currency = currency || 'USD';
    }
    if (orderId) properties.order_id = orderId;
    if (contentId) {
      properties.contents = [{
        content_id: contentId,
        content_name: contentName,
        ...(value !== undefined ? { price: value, quantity: 1 } : {}),
      }];
    }

    const user: Record<string, string> = {};
    const email = hashEmail(userEmail); if (email) user.email = email;
    const phone = hashPhone(userPhone); if (phone) user.phone = phone; // "phone", NOT "phone_number"
    const ext = hashExternalId(externalId); if (ext) user.external_id = ext;
    if (userIp) user.ip = userIp;               // raw, unhashed
    if (userAgent) user.user_agent = userAgent; // raw, unhashed
    if (ttclid) user.ttclid = ttclid;

    const body: Record<string, unknown> = {
      event_source: 'web',
      event_source_id: pixelCode,
      data: [{
        event: eventName,
        event_time: Math.floor(Date.now() / 1000), // UNIX SECONDS, UTC
        event_id: resolvedEventId ?? payload.eventId,
        user,
        page: { url: pageUrl }, // required by spec
        properties,
      }],
    };
    if (testEventCode ?? process.env.TIKTOK_TEST_EVENT_CODE) {
      body.test_event_code = testEventCode ?? process.env.TIKTOK_TEST_EVENT_CODE;
    }

    const response = await fetch(TIKTOK_EVENTS_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Access-Token': accessToken,
      },
      body: JSON.stringify(body),
    });

    const result = await response.json();
    // TikTok returns HTTP 200 even for validation errors; code !== 0 = failure
    if (result.code !== 0) {
      console.error('[TikTok Events] API error:', result);
      return { success: false, error: result.message || 'TikTok Events API failed' };
    }

    console.log('[TikTok Events] ✅ Event sent successfully:', { eventName, eventId: resolvedEventId });
    return { success: true, eventId: resolvedEventId };

  } catch (error) {
    console.error('[TikTok Events] Network/processing error:', error);
    return { success: false, error: error instanceof Error ? error.message : 'Unknown error' };
  }
}

/**
 * TikTok Standard Event Names (web event source).
 * DOWNLOAD intentionally omitted — it is an app-source event and registers
 * as a weak custom event when sent with event_source: "web".
 */
export const TIKTOK_EVENTS = {
  COMPLETE_PAYMENT: 'CompletePayment',
  COMPLETE_REGISTRATION: 'CompleteRegistration',
  START_TRIAL: 'StartTrial',
  INITIATE_CHECKOUT: 'InitiateCheckout',
  ADD_TO_CART: 'AddToCart',
  SEARCH: 'Search',
  VIEW_CONTENT: 'ViewContent',
} as const;
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run tests/services/adTracking/tiktokEventsService.test.ts`
Expected: PASS (all cases).

- [ ] **Step 5: Type-check**

Run: `npx tsc --noEmit 2>&1 | head -30`
Expected: errors ONLY in `unifiedEventDispatcher.ts` (references `TIKTOK_EVENTS.DOWNLOAD` and passes `value: String(...)` to the new numeric signature). Those are fixed in Task 3. No errors elsewhere.

- [ ] **Step 6: Commit — N/A (no-git rule)**

### Task 3: Dispatcher — numeric values, 5 new TikTok-only dispatchers, drop dead TikTok Download leg

**Files:**
- Modify: `src/services/adTracking/unifiedEventDispatcher.ts`
- Test: `tests/services/adTracking/unifiedEventDispatcher.test.ts`

- [ ] **Step 1: Write the failing test**

```typescript
// tests/services/adTracking/unifiedEventDispatcher.test.ts
import { describe, it, expect, vi, beforeEach } from 'vitest';

const tiktokMock = vi.fn();
vi.mock('@/services/adTracking/tiktokEventsService', () => ({
  sendTikTokEvent: (...args: unknown[]) => tiktokMock(...args),
  TIKTOK_EVENTS: {
    COMPLETE_PAYMENT: 'CompletePayment',
    COMPLETE_REGISTRATION: 'CompleteRegistration',
    START_TRIAL: 'StartTrial',
    INITIATE_CHECKOUT: 'InitiateCheckout',
    ADD_TO_CART: 'AddToCart',
    SEARCH: 'Search',
    VIEW_CONTENT: 'ViewContent',
  },
}));

const { dispatchAddToCartEvent } = await import('@/services/adTracking/unifiedEventDispatcher');

describe('dispatchAddToCartEvent (TikTok-only, 24h guard)', () => {
  beforeEach(() => { tiktokMock.mockReset(); });

  it('first impression sends AddToCart, second within 24h is suppressed', async () => {
    await dispatchAddToCartEvent({ userId: 'u1', userEmail: 'a@b.c' });
    expect(tiktokMock).toHaveBeenCalledTimes(1);
    expect(tiktokMock.mock.calls[0][0].eventName).toBe('AddToCart');

    await dispatchAddToCartEvent({ userId: 'u1', userEmail: 'a@b.c' });
    expect(tiktokMock).toHaveBeenCalledTimes(1); // suppressed
  });

  it('different users are not suppressed by each other', async () => {
    await dispatchAddToCartEvent({ userId: 'u2', userEmail: 'x@y.z' });
    await dispatchAddToCartEvent({ userId: 'u3', userEmail: 'p@q.r' });
    expect(tiktokMock).toHaveBeenCalledTimes(2);
  });

  it('deterministic event_id per user per day: paywall_<userId>_<ISO-date>', async () => {
    await dispatchAddToCartEvent({ userId: 'u9', userEmail: 'a@b.c' });
    const id1 = tiktokMock.mock.calls[0][0].eventId;
    expect(id1).toMatch(/^paywall_u9_\d{4}-\d{2}-\d{2}$/);
    // even if the guard were bypassed, same-day id dedups at TikTok
    expect(id1).toBe(`paywall_u9_${new Date().toISOString().slice(0, 10)}`);
  });

  it('value passed through numerically when provided', async () => {
    await dispatchAddToCartEvent({ userId: 'uA', userEmail: 'a@b.c', value: 9.99, currency: 'USD' });
    expect(tiktokMock.mock.calls[0][0].value).toBe(9.99);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/services/adTracking/unifiedEventDispatcher.test.ts`
Expected: FAIL — `dispatchAddToCartEvent` is not exported.

- [ ] **Step 3: Modify the dispatcher**

Edit `src/services/adTracking/unifiedEventDispatcher.ts`:

1. In `dispatchPurchaseEvent`, change TikTok leg: `value: amount,` (remove `String()` and its comment). Line ~81.
2. In `dispatchRegistrationEvent`, TikTok leg: `value: 0,` (line ~157). Meta/X legs unchanged.
3. In `dispatchDownloadEvent`, DELETE the entire TikTok leg (the `sendTikTokEvent({...})` call, lines ~225-234) and the `'TikTok'` entry from the `platforms` array — **keep** the constant-free Meta Lead and X legs. Adjust the `results.forEach` platforms array to `['Meta', 'X']`.
4. Append the five new TikTok-only dispatchers:

```typescript
// ---------------------------------------------------------------------------
// TikTok-only mid-funnel dispatchers
//
// Deliberately TikTok-only: Meta and X reporting must not silently gain new
// event traffic — that changes their optimization. Revisit deliberately.
// ---------------------------------------------------------------------------

interface MidFunnelEventData {
  userId: string;
  userEmail?: string;
  userIp?: string;
  userAgent?: string;
}

interface TrialEventData extends MidFunnelEventData {
  amount: number;
  currency: string;
  orderId: string;
}

/** StartTrial — RC INITIAL_PURCHASE on a trial product (sent INSTEAD of CompletePayment). */
export async function dispatchStartTrialEvent(d: TrialEventData): Promise<void> {
  const results = await Promise.allSettled([
    sendTikTokEvent({
      eventName: TIKTOK_EVENTS.START_TRIAL,
      value: d.amount,
      currency: d.currency,
      orderId: d.orderId,
      userEmail: d.userEmail,
      userIp: d.userIp,
      userAgent: d.userAgent,
      appUserId: d.userId,
    }),
  ]);
  logTikTokOnlyResult(results, 'StartTrial');
}

/** InitiateCheckout — Polar/Paystack checkout session created. */
export async function dispatchInitiateCheckoutEvent(d: TrialEventData): Promise<void> {
  const results = await Promise.allSettled([
    sendTikTokEvent({
      eventName: TIKTOK_EVENTS.INITIATE_CHECKOUT,
      value: d.amount,
      currency: d.currency,
      orderId: d.orderId,
      userEmail: d.userEmail,
      userIp: d.userIp,
      userAgent: d.userAgent,
      appUserId: d.userId,
    }),
  ]);
  logTikTokOnlyResult(results, 'InitiateCheckout');
}

/** ViewContent — course opened. value/currency omitted (non-commerce). */
export async function dispatchViewContentEvent(
  d: MidFunnelEventData & { contentId: string; contentName?: string; url?: string },
): Promise<void> {
  const results = await Promise.allSettled([
    sendTikTokEvent({
      eventName: TIKTOK_EVENTS.VIEW_CONTENT,
      eventId: `view_${d.contentId}_${d.userId}`,
      contentId: d.contentId,
      contentName: d.contentName,
      url: d.url,
      userEmail: d.userEmail,
      userIp: d.userIp,
      userAgent: d.userAgent,
      appUserId: d.userId,
    }),
  ]);
  logTikTokOnlyResult(results, 'ViewContent');
}

/** Search — topic submitted for AI course generation. */
export async function dispatchSearchEvent(
  d: MidFunnelEventData & { searchString: string },
): Promise<void> {
  const results = await Promise.allSettled([
    sendTikTokEvent({
      eventName: TIKTOK_EVENTS.SEARCH,
      eventId: `search_${d.userId}_${Date.now()}`,
      searchString: d.searchString,
      userEmail: d.userEmail,
      userIp: d.userIp,
      userAgent: d.userAgent,
      appUserId: d.userId,
    }),
  ]);
  logTikTokOnlyResult(results, 'Search');
}

// AddToCart 24h per-user guard. Single-instance deployment (max_instances: 1)
// makes an in-memory map sound; deterministic event_id dedups across restarts.
const addToCartLastSent = new Map<string, number>();
const ADD_TO_CART_COOLDOWN_MS = 24 * 60 * 60 * 1000;

/** AddToCart — paywall impression (purchase intent). Max once per user per 24h. */
export async function dispatchAddToCartEvent(
  d: MidFunnelEventData & { value?: number; currency?: string; productId?: string },
): Promise<void> {
  const last = addToCartLastSent.get(d.userId);
  if (last && Date.now() - last < ADD_TO_CART_COOLDOWN_MS) return;
  addToCartLastSent.set(d.userId, Date.now());

  const day = new Date().toISOString().slice(0, 10);
  const results = await Promise.allSettled([
    sendTikTokEvent({
      eventName: TIKTOK_EVENTS.ADD_TO_CART,
      eventId: `paywall_${d.userId}_${day}`,
      ...(d.value !== undefined ? { value: d.value, currency: d.currency || 'USD' } : {}),
      ...(d.productId ? { contentId: d.productId, contentName: d.productId } : {}),
      userEmail: d.userEmail,
      userIp: d.userIp,
      userAgent: d.userAgent,
      appUserId: d.userId,
    }),
  ]);
  logTikTokOnlyResult(results, 'AddToCart');
}

function logTikTokOnlyResult(results: PromiseSettledResult<unknown>[], label: string): void {
  results.forEach((result) => {
    if (result.status === 'fulfilled') {
      console.log(`[Ad Event Dispatcher] ✅ TikTok ${label} success`);
    } else {
      console.error(`[Ad Event Dispatcher] ❌ TikTok ${label} failed:`, result.reason);
    }
  });
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/services/adTracking/unifiedEventDispatcher.test.ts`
Expected: PASS.

- [ ] **Step 5: Type-check**

Run: `npx tsc --noEmit 2>&1 | head -30`
Expected: ZERO errors (dispatcher's DOWNLOAD reference and String() values now gone).

- [ ] **Step 6: Commit — N/A (no-git rule)**

### Task 4: Meta CAPI phone fix

**Files:**
- Modify: `src/services/adTracking/metaCapiService.ts` (hash helpers → import from pii.ts)

- [ ] **Step 1: Replace the local hashData usage**

In `src/services/adTracking/metaCapiService.ts`:

1. Replace `import crypto from 'crypto';` with:
```typescript
import { hashEmail, hashPhone, hashExternalId } from './pii';
```
2. DELETE the local `hashData` function (lines ~35-41).
3. In the `user_data` block (~line 81), change:
```typescript
// before
em: hashData(userEmail), // Hashed email
ph: hashData(userPhone), // Hashed phone
extern_id: hashData(appUserId), // Hashed internal user ID
// after
em: hashEmail(userEmail), // sha256(trim+lowercase)
ph: hashPhone(userPhone), // sha256(E.164-normalized) — Meta requires E.164 too
extern_id: hashExternalId(appUserId), // sha256(trim)
```

(No new test needed — hashing is covered by `pii.test.ts`; Meta payload shape is unchanged.)

- [ ] **Step 2: Type-check + existing tests**

Run: `npx tsc --noEmit && npx vitest run tests/services/adTracking/`
Expected: zero tsc errors; all adTracking tests pass.

- [ ] **Step 3: Commit — N/A (no-git rule)**

---

## Chunk 2: Call-site wiring (auth, RevenueCat, payments, AI, course)

### Task 5: auth-controller — real IP/UA + OAuth registration dispatch

**Files:**
- Modify: `src/controllers/auth-controller.ts:243-252`
- Modify: `src/controllers/googleAuthController.ts` (after both `prisma.user.create` calls: ~line 130 and ~483)
- Modify: `src/controllers/oauth-controller.ts` (after both `prisma.user.create` calls: ~line 139 and ~760)

- [ ] **Step 1: auth-controller.ts — pass real ip/UA**

At `auth-controller.ts:243` replace:

```typescript
          // Non-blocking ad conversion tracking for new user registration
          dispatchRegistrationEvent({
            userId: createdUser.id,
            userEmail: createdUser.email,
            // Note: IP and user agent not available in this context
            // These will be undefined, which is acceptable for CAPI
          }).catch(error => {
```

with:

```typescript
          // Non-blocking ad conversion tracking for new user registration
          // (attachMetadata middleware supplies ip/userAgent on every request)
          dispatchRegistrationEvent({
            userId: createdUser.id,
            userEmail: createdUser.email,
            userIp: req.metadata?.ip,
            userAgent: req.metadata?.userAgent,
          }).catch(error => {
```

- [ ] **Step 2: googleAuthController.ts — fire registration at both user-creation sites**

Add the import at the top (after the existing `express` import):
```typescript
import { dispatchRegistrationEvent } from '@/services/adTracking';
```

**Site 1** (~line 130, native Google sign-in): immediately after the `const newUser = await prisma.user.create({...});` closing `});`, insert:

```typescript
    // Non-blocking ad conversion tracking (consistent with email signup)
    dispatchRegistrationEvent({
      userId: newUser.id,
      userEmail: newUser.email,
      userIp: req.metadata?.ip,
      userAgent: req.metadata?.userAgent,
    }).catch(err => log.warn('[Google native auth] Registration ad tracking failed:', err.message));
```

**Site 2** (~line 483, web Google OAuth): same insertion after its `prisma.user.create` call:

```typescript
      // Non-blocking ad conversion tracking (consistent with email signup)
      dispatchRegistrationEvent({
        userId: newUser.id,
        userEmail: newUser.email,
        userIp: req.metadata?.ip,
        userAgent: req.metadata?.userAgent,
      }).catch(err => log.warn('[Google OAuth] Registration ad tracking failed:', err.message));
```

NOTE: verify the surrounding log object name at each site (`log` vs `logger`) and match whichever is imported in that file. Do NOT wire `oauth-controller.ts:911` (`handleAppleWithPrivateEmail`) — deliberately skipped per spec (unverified users).

- [ ] **Step 3: oauth-controller.ts — fire registration at both verified-user sites**

Add import:
```typescript
import { dispatchRegistrationEvent } from '@/services/adTracking';
```

**Site 1** (~line 139, Google OAuth new user — after the `prisma.user.create({...} as any);` call):
```typescript
        // Non-blocking ad conversion tracking (consistent with email signup)
        dispatchRegistrationEvent({
          userId: newUser.id,
          userEmail: newUser.email,
          userIp: req.metadata?.ip,
          userAgent: req.metadata?.userAgent,
        }).catch(err => log.warn('[Google OAuth] Registration ad tracking failed:', err.message));
```

**Site 2** (~line 760, Apple sign-in new user — after its `prisma.user.create`):
```typescript
        // Non-blocking ad conversion tracking (consistent with email signup)
        dispatchRegistrationEvent({
          userId: newUser.id,
          userEmail: newUser.email,
          userIp: req.metadata?.ip,
          userAgent: req.metadata?.userAgent,
        }).catch(err => log.warn('[Apple auth] Registration ad tracking failed:', err.message));
```

- [ ] **Step 4: Type-check**

Run: `npx tsc --noEmit`
Expected: zero errors. (If `req.metadata` errors, the file lacks the ambient declaration — add `import '@/middleware/attachMetadata';` at top OR reference `req.metadata` via the declared module. The declaration is global via `declare module "express-serve-static-core"` once any file imports the middleware; server.ts already imports it, but per-file tsc may need the direct import. Prefer adding the import.)

- [ ] **Step 5: Run auth-related tests**

Run: `npx vitest run tests/controllers/ tests/middleware/`
Expected: PASS (no behavioral change to responses).

- [ ] **Step 6: Commit — N/A (no-git rule)**

### Task 6: RevenueCat webhook — StartTrial branch, AddToCart on PAYWALL_IMPRESSION

**Files:**
- Modify: `src/routes/webhooks/revenuecat.ts` (~370-410 and ~507-516)

- [ ] **Step 1: Update imports**

```typescript
import { dispatchPurchaseEvent, dispatchStartTrialEvent, dispatchAddToCartEvent } from '@/services/adTracking';
```

- [ ] **Step 2: StartTrial-instead-of-CompletePayment branch**

At `revenuecat.ts:374` (the `dispatchPurchaseEvent` call), wrap it with the trial logic. Replace:

```typescript
      // Dispatch to all ad platforms (Meta, TikTok, X)
      // This runs asynchronously and won't block the webhook response
      dispatchPurchaseEvent({
        userId: user.id,
        amount: purchaseAmount,
        currency: currency,
        orderId,
        productName: product_id || 'Pro Subscription',
        userEmail: user.email,
        userPhone: user.phoneNumber || undefined,
        // Note: IP and user agent not available in webhook context
        // These will be undefined, which is acceptable for CAPI
      }).catch(err => {
        // Log errors but don't fail the webhook
        log.error(`[RevenueCat Webhook] Ad tracking failed:`, err);
      });
```

with:

```typescript
      // Trial-vs-purchase logic for ad platforms:
      // a trial INITIAL_PURCHASE reports price 0 — sending CompletePayment would
      // log a $0 conversion AND double-fire the purchase intent. Send StartTrial
      // (TikTok-only) instead; CompletePayment fires for paid/converting events.
      const isTrialStart = type === 'INITIAL_PURCHASE' && isTrial && !isRenewal;

      if (isTrialStart) {
        dispatchStartTrialEvent({
          userId: user.id,
          amount: purchaseAmount,
          currency: currency,
          orderId,
          userEmail: user.email,
        }).catch(err => {
          log.error(`[RevenueCat Webhook] StartTrial tracking failed:`, err);
        });
      } else {
        // Dispatch to all ad platforms (Meta, TikTok, X)
        // This runs asynchronously and won't block the webhook response
        dispatchPurchaseEvent({
          userId: user.id,
          amount: purchaseAmount,
          currency: currency,
          orderId,
          productName: product_id || 'Pro Subscription',
          userEmail: user.email,
          userPhone: user.phoneNumber || undefined,
          // Note: IP and user agent not available in webhook context
          // These will be undefined, which is acceptable for CAPI
        }).catch(err => {
          // Log errors but don't fail the webhook
          log.error(`[RevenueCat Webhook] Ad tracking failed:`, err);
        });
      }
```

NOTE: `isTrial` and `isRenewal` are currently computed at ~line 399-400 AFTER this call. Move those two lines ABOVE the tracking block:
```typescript
      const isTrial = product_id?.toLowerCase().includes('trial');
      const isRenewal = type === 'RENEWAL';
```
and delete the later duplicates (keep the AppsFlyer call that uses them unchanged).

- [ ] **Step 3: AddToCart on PAYWALL_IMPRESSION**

In the `case 'PAYWALL_IMPRESSION':` block (~line 507), after the existing `trackPaywallEvent` call, add:

```typescript
      // TikTok AddToCart — paywall impression as purchase-intent signal.
      // 24h per-user guard inside the dispatcher; value from product context.
      // IP intentionally omitted: webhook origin is RevenueCat, not the user.
      dispatchAddToCartEvent({
        userId: user.id,
        userEmail: user.email,
        ...(product_id ? { value: extractPriceFromProductId(product_id), currency: 'USD', productId: product_id } : {}),
      }).catch(err => {
        log.error('[RevenueCat Webhook] AddToCart tracking failed:', err);
      });
```

- [ ] **Step 4: TRIAL_CONVERSION case**

Add `'TRIAL_CONVERSION'` to the purchase case block (line 320) so a paid conversion after trial fires `CompletePayment`:

```typescript
    case 'INITIAL_PURCHASE':
    case 'TRIAL_CONVERSION':   // ← add this line
    case 'RENEWAL':
```

- [ ] **Step 5: Type-check + webhook tests**

Run: `npx tsc --noEmit && npx vitest run tests/routes/`
Expected: zero tsc errors; route tests pass.

- [ ] **Step 6: Commit — N/A (no-git rule)**

### Task 7: payment-controller — InitiateCheckout

**Files:**
- Modify: `src/controllers/payment-controller.ts` (Polar checkout ~line 138; Paystack checkout success path)

- [ ] **Step 1: Add import**

```typescript
import { dispatchInitiateCheckoutEvent } from "@/services/adTracking";
```

- [ ] **Step 2: Polar — after successful checkout creation**

In `createPolarCheckout`, after:
```typescript
    const checkoutData: PolarCheckoutResponse = await response.json();

    logger.success(
      "PaymentController",
      `Created checkout session ${checkoutData.id} for user ${user.email}`
    );
```
insert:
```typescript
    // TikTok InitiateCheckout — non-blocking, TikTok-only by design
    dispatchInitiateCheckoutEvent({
      userId: user.id,
      userEmail: user.email,
      amount: 0, // Polar price unknown server-side; intent signal
      currency: "USD",
      orderId: checkoutData.id,
      userIp: req.metadata?.ip,
      userAgent: req.metadata?.userAgent,
    }).catch(err => logger.error("PaymentController", `InitiateCheckout tracking failed: ${err}`));
```

- [ ] **Step 3: Paystack — after successful transaction initialization**

Find the success path in `createPaystackCheckout` (after the Paystack API responds OK, before/alongside `res.json`), insert the equivalent:
```typescript
    // TikTok InitiateCheckout — non-blocking, TikTok-only by design
    dispatchInitiateCheckoutEvent({
      userId: user.id,
      userEmail: user.email,
      amount: planConfig.amount / 100, // kobo → NGN major units
      currency: "NGN",
      orderId: /* the Paystack authorization_url's reference or the transaction reference from the response body — read the actual response shape at the call site */,
      userIp: req.metadata?.ip,
      userAgent: req.metadata?.userAgent,
    }).catch(err => logger.error("PaymentController", `InitiateCheckout tracking failed: ${err}`));
```

Read the surrounding code first: use whatever reference field the Paystack `initialize` response actually provides (typically `data.reference`); do not guess — open the success branch and mirror the fields it already destructures for the `res.json(...)` response.

- [ ] **Step 4: Type-check**

Run: `npx tsc --noEmit`
Expected: zero errors.

- [ ] **Step 5: Commit — N/A (no-git rule)**

### Task 8: ai-controller Search + course-controller ViewContent

**Files:**
- Modify: `src/controllers/ai-controller.ts` (generateTopics, ~line 195)
- Modify: `src/controllers/course-controller.ts` (getCourse, ~line 404)

- [ ] **Step 1: ai-controller — Search event**

Add import:
```typescript
import { dispatchSearchEvent } from "@/services/adTracking";
```

In `generateTopics`, immediately after `const userId = getUserId(req);` (line ~207), insert:

```typescript
  // TikTok Search — topic submission is the product's search-equivalent action.
  // Fire-and-forget; never blocks AI generation.
  dispatchSearchEvent({
    userId,
    searchString: courseName,
    userIp: req.metadata?.ip,
    userAgent: req.metadata?.userAgent,
  }).catch(() => { /* non-blocking by contract */ });
```

(No `userEmail` — `getUserId` extracts only the id; acceptable per spec, external_id still matches.)

- [ ] **Step 2: course-controller — ViewContent event**

Add import:
```typescript
import { dispatchViewContentEvent } from "@/services/adTracking";
```

In `getCourse` (line ~404), after the ownership check passes and before `res.json(...)`, insert:

```typescript
  // TikTok ViewContent — course opened (non-commerce: no value/currency).
  dispatchViewContentEvent({
    userId: user.id,
    userEmail: user.email,
    contentId: course.id,
    contentName: course.title,
    url: `${process.env.CLIENT_URL || "https://app.learnrithm.com"}/course/${course.id}`,
    userIp: req.metadata?.ip,
    userAgent: req.metadata?.userAgent,
  }).catch(() => { /* non-blocking by contract */ });
```

- [ ] **Step 3: Type-check + controller tests**

Run: `npx tsc --noEmit && npx vitest run tests/controllers/`
Expected: zero errors; tests pass.

- [ ] **Step 4: Commit — N/A (no-git rule)**

---

## Chunk 3: Config, docs, full verification

### Task 9: Environment configuration

**Files:**
- Modify: `.env` (lines 62-63, preserve leading-space formatting)
- Modify: `.env.development.local` (lines 62-63)
- Modify: `.env.example` (lines ~109-110)

- [ ] **Step 1: `.env` — set real credentials**

Replace (preserving the two-space leading indentation exactly as in the file):
```
  TIKTOK_PIXEL_ID=your_pixel_id
  TIKTOK_ACCESS_TOKEN=your_access_token
```
with:
```
  TIKTOK_PIXEL_ID=D6F009RC77UF9N4T8T5G
  TIKTOK_ACCESS_TOKEN=6d0184a093b34cfdf489f45887ea5bea1f865acb
  TIKTOK_TEST_EVENT_CODE=
```

- [ ] **Step 2: `.env.development.local` — same replacement (same lines)**

- [ ] **Step 3: `.env.example` — document the new var**

Replace:
```
TIKTOK_PIXEL_ID=your-tiktok-pixel-id-here
TIKTOK_ACCESS_TOKEN=your-tiktok-token-here
```
with:
```
TIKTOK_PIXEL_ID=your-tiktok-pixel-id-here
TIKTOK_ACCESS_TOKEN=your-tiktok-token-here
# Optional: set to validate events in TikTok Events Manager before going live. Remove for prod traffic.
TIKTOK_TEST_EVENT_CODE=
```

- [ ] **Step 4: Commit — N/A (no-git rule)**

### Task 10: Full verification

- [ ] **Step 1: Full type-check**

Run: `npx tsc --noEmit`
Expected: zero errors.

- [ ] **Step 2: Full backend test suite**

Run: `npm test 2>&1 | tail -20`
Expected: all previously passing tests still pass (733 baseline). New tests included.

- [ ] **Step 3: Build check**

Run: `npm run build 2>&1 | tail -5`
Expected: tsup builds cleanly (this does NOT type-check — tsc above is the real gate).

- [ ] **Step 4: Local smoke test — send a real test event to TikTok**

```bash
cat > /tmp/tt-smoke.mjs <<'EOF'
process.env.TIKTOK_PIXEL_ID = 'D6F009RC77UF9N4T8T5G';
process.env.TIKTOK_ACCESS_TOKEN = '6d0184a093b34cfdf489f45887ea5bea1f865acb';
process.env.TIKTOK_TEST_EVENT_CODE = ''; // set a real code from Events Manager if validating there
// tsup build output — run against the compiled service
const { sendTikTokEvent } = await import('./dist/services/adTracking/tiktokEventsService.js');
const r = await sendTikTokEvent({
  eventName: 'ViewContent',
  eventId: `smoke_${Date.now()}`,
  userId: 'smoke-test',
  url: 'https://app.learnrithm.com/smoke',
});
console.log('RESULT:', JSON.stringify(r));
EOF
node /tmp/tt-smoke.mjs
```
Expected: `RESULT: {"success":true,...}`. If `success:false` with an API error, read the message — pixel/token mismatch vs payload issue.

- [ ] **Step 5: Prod secrets (interactive — ask Peter to run or run if wrangler works)**

Local wrangler is broken (workerd platform mismatch). Try: `npx --yes @cloudflare/workers-bin@latest --version` or reinstall `npm i -D workerd@latest` then `npx wrangler secret list`. If unfixable, hand Peter these two commands:
```bash
npx wrangler secret put TIKTOK_PIXEL_ID   # value: D6F009RC77UF9N4T8T5G
npx wrangler secret put TIKTOK_ACCESS_TOKEN  # value: <the token>
```
Note: `TIKTOK_TEST_EVENT_CODE` is NOT in `FORWARD_ENV` (`cloudflare/container.ts`) — test-event validation is local-only by design.

- [ ] **Step 6: Commit — N/A (no-git rule)**

### Task 11: Spec cross-check

- [ ] **Step 1: Re-read the spec's "Files touched" table and confirm every row is done**

`docs/superpowers/specs/2026-09-04-tiktok-events-api-design.md` — check each row against the working tree. Any discrepancy → fix or explain.

- [ ] **Step 2: Final report to Peter**

Summarize: what was broken, what changed, test results, smoke-test result, remaining manual steps (wrangler secrets, optional Events Manager validation), and the token-rotation recommendation.
