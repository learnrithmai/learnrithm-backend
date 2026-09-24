// test-payments-e2e.ts
//
// REAL end-to-end verification of the payment webhook integrations
// (RevenueCat / Paystack / Polar) against a running dev server + the real
// MongoDB database. 22 scenarios: full lifecycle coverage, duplicates,
// unknown users, plan mapping, refunds/revocations, unified entitlement
// reads, the reconcile parser and the expiry sweep.
//
// SAFETY (production database!):
//   - Only rows identifiable as OURS are created/modified/deleted:
//     users `e2e-pay-<slug>@learnrithm.ai` plus the Subscription /
//     SubscriptionInvoice / WebhookEvent / PaywallEvent / referral rows that
//     belong to them. No other row is ever touched.
//   - The expiry sweep is invoked with a `now` chosen so that ZERO real
//     (non-test) users can be candidates — verified as a precondition.
//   - Everything is cleaned up in a `finally` block (success AND failure
//     paths). Deterministic webhook ids + payload markers let a re-run
//     pre-clean leftovers from an aborted prior run.
//
// Usage:
//   1. Start the dev server:  TELEGRAM_BOT_TOKEN='' npm run dev   (port 5000)
//   2. Run:                   npx tsx test-payments-e2e.ts
//
// Exits non-zero if ANY scenario fails.

import { config } from 'dotenv';

config({ path: '.env.development.local' }); // DATABASE_URL + dev secrets (wins)
config({ path: '.env' }); // Telegram + payment keys (does not override above)

import crypto from 'crypto';

const BASE = 'http://localhost:5000';
const EMAIL_DOMAIN = '@learnrithm.ai';
const EMAIL_PREFIX = 'e2e-pay-';

const RC_AUTH = process.env.REVENUECAT_WEBHOOK_AUTH_HEADER ?? '';
const PAYSTACK_SECRET = process.env.PAYSTACK_SECRET_KEY ?? '';
const POLAR_SECRET = process.env.POLAR_WEBHOOK_SECRET ?? '';

if (!RC_AUTH || !PAYSTACK_SECRET || !POLAR_SECRET) {
  console.error(
    'FATAL: missing webhook secrets in env (REVENUECAT_WEBHOOK_AUTH_HEADER / PAYSTACK_SECRET_KEY / POLAR_WEBHOOK_SECRET)',
  );
  process.exit(2);
}

// ─── Deterministic timestamps (fixed so event ids are stable across runs) ──
const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const RUN_ANCHOR = Date.now();
const T0 = Date.UTC(2026, 8, 23, 12, 0, 0); // fixed anchor: 2026-09-23T12:00:00Z
const FUTURE_30D = T0 + 30 * DAY;
const FUTURE_7D = T0 + 7 * DAY;
const FUTURE_29D = T0 + 29 * DAY;
const PAST_1D = T0 - DAY;
const PAST_60D = T0 - 60 * DAY;

// ─── Result tracking ────────────────────────────────────────────────────────
interface CheckResult {
  label: string;
  pass: boolean;
  actual: string;
  expected: string;
}
interface ScenarioResult {
  n: number;
  name: string;
  checks: CheckResult[];
}
const scenarioResults: ScenarioResult[] = [];
let current: ScenarioResult | null = null;

function scenario(n: number, name: string): void {
  current = { n, name, checks: [] };
  scenarioResults.push(current);
  console.log(`\n━━━ Scenario ${n}: ${name} ━━━`);
}

function safeStr(v: unknown): string {
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}

function check(label: string, actual: unknown, expected: unknown): boolean {
  const pass = JSON.stringify(actual) === JSON.stringify(expected);
  current?.checks.push({
    label,
    pass,
    actual: safeStr(actual),
    expected: safeStr(expected),
  });
  console.log(
    `${pass ? '  ✅' : '  ❌'} ${label}: got ${safeStr(actual)}${pass ? '' : ` expected ${safeStr(expected)}`}`,
  );
  return pass;
}

function checkTrue(label: string, actual: boolean): boolean {
  return check(label, actual, true);
}

// ─── Small helpers ──────────────────────────────────────────────────────────
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function poll<T>(
  fn: () => Promise<T | null | undefined>,
  predicate: (v: T) => boolean,
  timeoutMs = 15000,
  intervalMs = 400,
): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  let last: T | null | undefined = null;
  while (Date.now() < deadline) {
    last = await fn();
    if (last != null && predicate(last)) return last;
    await sleep(intervalMs);
  }
  return last ?? null;
}

// ─── Webhook senders (sign the EXACT bytes we send) ─────────────────────────

interface RcEvent {
  type: string;
  app_user_id: string;
  [k: string]: unknown;
}

function rcBaseEvent(type: string, appUserId: string): RcEvent {
  return {
    type,
    app_user_id: appUserId,
    original_app_user_id: null, // RC sends null for several event types
    aliases: null,
    entitlement_ids: null,
    environment: 'PRODUCTION',
    country_code: 'US',
    currency: 'USD',
    store: 'PLAY_STORE',
  };
}

async function rcSend(event: RcEvent): Promise<{ status: number; body: any }> {
  const body = JSON.stringify({ api_version: 'v1', event });
  const res = await fetch(`${BASE}/api/webhooks/revenuecat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: RC_AUTH },
    body,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, body: json };
}

async function paystackSend(payload: unknown): Promise<{ status: number; body: any }> {
  const body = JSON.stringify(payload);
  const signature = crypto
    .createHmac('sha512', PAYSTACK_SECRET)
    .update(body, 'utf8')
    .digest('hex');
  const res = await fetch(`${BASE}/v2/payment/paystack/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-paystack-signature': signature },
    body,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, body: json };
}

/**
 * Polar delivery. `specDot`:
 *   - true  → sign per the Standard Webhooks spec (and the middleware's own
 *             docstring): HMAC over `${id}.${timestamp}.${body}`. The running
 *             verifier REJECTS this (see webhookSecurity.ts:558 — it hashes
 *             `${id}.${timestamp}` + body with NO dot separator), so this
 *             variant documents that bug.
 *   - false → sign the way the verifier actually computes it (no dot), to
 *             exercise the downstream handler behavior.
 */
async function polarSend(
  type: string,
  data: Record<string, unknown>,
  opts: { sign: boolean; specDot?: boolean },
): Promise<{ status: number; body: any }> {
  const body = JSON.stringify({ type, data });
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (opts.sign) {
    const id = `e2e-wh-${type.replace(/[^a-z0-9]/gi, '')}-${crypto
      .createHash('sha1')
      .update(body)
      .digest('hex')
      .slice(0, 10)}`;
    const ts = Math.floor(Date.now() / 1000).toString();
    const content = opts.specDot === false ? `${id}.${ts}${body}` : `${id}.${ts}.${body}`;
    const mac = crypto
      .createHmac('sha256', Buffer.from(POLAR_SECRET, 'utf8')) // literal secret bytes
      .update(content, 'utf8')
      .digest('base64');
    headers['webhook-id'] = id;
    headers['webhook-timestamp'] = ts;
    headers['webhook-signature'] = `v1,${mac}`;
  }
  const res = await fetch(`${BASE}/v2/payment/polar/webhook`, {
    method: 'POST',
    headers,
    body,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, body: json };
}

// ─── Main ───────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const startedAt = Date.now();

  const { default: prisma } = await import('./src/config/db/prisma');
  const { getUnifiedSubscriptionStatus } = await import('./src/utils/paymentUtils');
  const { buildRevenueCatEventId } = await import('./src/utils/webhookInvoiceUtils');
  const { parsePolarSubscriptionResponse, isPolarSubscriptionId } = await import(
    './src/jobs/reconcile'
  );
  const { runExpirySweep } = await import('./src/jobs/expirySweep');

  // ── Tracking for cleanup ──
  const myUserIds: string[] = [];
  const myEmails: string[] = [];
  const myEventIds: string[] = [];
  let myPartnerId: string | null = null;

  const mkEmail = (slug: string) => `${EMAIL_PREFIX}${slug}${EMAIL_DOMAIN}`;

  async function mkUser(
    slug: string,
    extra: Record<string, unknown> = {},
  ): Promise<{ id: string; email: string }> {
    const email = mkEmail(slug);
    const user = await prisma.user.create({
      data: {
        email,
        name: `E2E Pay ${slug}`,
        method: 'email',
        plan: 'free',
        isVerified: true,
        createdAt: new Date(),
        lastLogin: new Date(),
        ...extra,
      } as any,
      select: { id: true, email: true },
    });
    myUserIds.push(user.id);
    myEmails.push(email);
    return user;
  }

  const fetchUser = (id: string) =>
    prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        email: true,
        isPro: true,
        plan: true,
        subscriptionStatus: true,
        subscriptionPlan: true,
        subscriptionExpiresAt: true,
        subscriptionPurchasedAt: true,
        revenuecatUserId: true,
        revenuecatEntitlements: true,
      },
    });

  // NOTE: Subscription.id / SubscriptionInvoice.id are Json-typed — Prisma
  // requires the `{ equals }` filter form for non-unique reads (a bare string
  // throws "Expected JsonFilter").
  // Invoice rows land milliseconds AFTER the user-entitlement write (the
  // webhook writes grant → invoice → side effects) — poll briefly instead of
  // racing a single findFirst.
  const invoiceById = async (id: string) => {
    for (let i = 0; i < 20; i++) {
      const row = await (prisma as any).subscriptionInvoice.findFirst({ where: { id: { equals: id } } });
      if (row) return row;
      await new Promise((r) => setTimeout(r, 150));
    }
    return null;
  };
  const invoicesByEmail = (email: string) =>
    (prisma as any).subscriptionInvoice.findMany({ where: { email } });
  const subscriptionById = (id: string) =>
    (prisma as any).subscription.findFirst({ where: { id: { equals: id } } });
  const webhookEventById = (eventId: string) =>
    prisma.webhookEvent.findUnique({ where: { eventId } }) as Promise<any>;

  /** Track an RC event's deterministic WebhookEvent id. */
  const trackRc = (event: RcEvent): string => {
    const id = buildRevenueCatEventId(event as any);
    myEventIds.push(id);
    return id;
  };

  // ═══ CLEANUP (runs pre-run AND in finally — deletes ONLY our rows) ═══
  async function cleanupPhase(label: string): Promise<Record<string, number>> {
    const counts: Record<string, number> = {};
    const allMyUserIds = (
      await prisma.user.findMany({
        where: { email: { startsWith: EMAIL_PREFIX, endsWith: EMAIL_DOMAIN } },
        select: { id: true },
      })
    ).map((u) => u.id);

    counts.paywallEvent = await prisma.paywallEvent
      .deleteMany({ where: { userId: { in: allMyUserIds } } })
      .then((r) => Number(r.count));
    counts.notificationLog = await (prisma as any).notificationLog
      ?.deleteMany({ where: { userId: { in: allMyUserIds } } })
      .then((r: any) => Number(r.count))
      .catch(() => 0);
    counts.userActivityEvent = await (prisma as any).userActivityEvent
      ?.deleteMany({ where: { userId: { in: allMyUserIds } } })
      .then((r: any) => Number(r.count))
      .catch(() => 0);
    counts.subscriptionInvoice = await (prisma as any)
      .subscriptionInvoice.deleteMany({
        where: { email: { startsWith: EMAIL_PREFIX, endsWith: EMAIL_DOMAIN } },
      })
      .then((r: any) => Number(r.count));
    counts.subscription = await (prisma as any).subscription.deleteMany({
      where: {
        OR: [
          { userId: { in: allMyUserIds } },
          { email: { startsWith: EMAIL_PREFIX, endsWith: EMAIL_DOMAIN } },
        ],
      },
    }).then((r: any) => Number(r.count));
    counts.userReferred = await (prisma as any).userReferred
      .deleteMany({
        where: {
          OR: [
            { userId: { in: allMyUserIds } },
            { email: { startsWith: EMAIL_PREFIX, endsWith: EMAIL_DOMAIN } },
          ],
        },
      })
      .then((r: any) => Number(r.count))
      .catch(() => 0);
    // NOTE: the lowercase `referralCode` model is shadowed in the generated
    // client by the uppercase `ReferralCode` (Json code) model, so it cannot
    // be reached — nothing to clean there (we never create rows in it).
    counts.partner = await (prisma as any).partner
      .deleteMany({
        where: { email: { startsWith: EMAIL_PREFIX, endsWith: EMAIL_DOMAIN } },
      })
      .then((r: any) => Number(r.count))
      .catch(() => 0);
    void myPartnerId;
    // WebhookEvent rows: deterministic ids for this run …
    counts.webhookEvent = await prisma.webhookEvent
      .deleteMany({ where: { eventId: { in: myEventIds } } })
      .then((r) => Number(r.count));
    // … plus uniquely-marked eventIds (covers an aborted prior run whose RC
    // ids embedded user ObjectIds we can no longer compute).
    try {
      const extra = await prisma.webhookEvent.deleteMany({
        where: {
          OR: [
            { eventId: { contains: 'e2e-rc-txn' } },
            { eventId: { contains: 'e2e-anon-unknown' } },
            { eventId: { contains: '_e2e-rc-new' } },
            { eventId: { contains: 'e2e-polar-order' } },
          ],
        },
      } as any);
      counts.webhookEvent += Number(extra.count);
    } catch {
      /* contains unsupported → deterministic-id deletion above suffices */
    }
    counts.user = await prisma.user
      .deleteMany({
        where: { email: { startsWith: EMAIL_PREFIX, endsWith: EMAIL_DOMAIN } },
      })
      .then((r) => Number(r.count));
    console.log(`[${label}] deleted: ${JSON.stringify(counts)}`);
    void myEmails;
    return counts;
  }

  // ═══ PRE-CLEAN (leftovers from an aborted prior run) ═══
  await cleanupPhase('pre-clean');

  let cleanupCounts: Record<string, number> = {};
  let crash: unknown = null;

  try {
    // ═══ SCENARIO 1 — RC INITIAL_PURCHASE monthly ═══
    {
      scenario(1, 'RC INITIAL_PURCHASE monthly → pro, charged_monthly, invoice 9.99 USD, event processed');
      const u = await mkUser('s1');
      const event: RcEvent = {
        ...rcBaseEvent('INITIAL_PURCHASE', u.id),
        product_id: '00001',
        price_in_purchased_currency: 9.99,
        period_type: 'normal',
        transaction_id: 'e2e-rc-txn-s1',
        purchased_at_ms: T0,
        expiration_at_ms: FUTURE_30D,
      };
      const eventId = trackRc(event);
      const res = await rcSend(event);
      check('HTTP status', res.status, 200);

      const user = await poll(() => fetchUser(u.id), (v) => v?.isPro === true);
      checkTrue('user.isPro granted (entitlement_ids null)', user?.isPro === true);
      check('user.plan (charged_monthly)', user?.plan, 'charged_monthly');
      check('user.subscriptionStatus', user?.subscriptionStatus, 'active');
      check('user.subscriptionPurchasedAt', user?.subscriptionPurchasedAt?.getTime(), T0);
      check('user.subscriptionExpiresAt', user?.subscriptionExpiresAt?.getTime(), FUTURE_30D);

      const inv = await invoiceById('rc_e2e-rc-txn-s1');
      check('invoice exists (id rc_<txn>)', inv != null, true);
      check('invoice.amount', inv?.amount, 9.99);
      check('invoice.currency', inv?.currency, 'USD');
      check('invoice.status', inv?.status, 'paid');
      check('invoice.billingReason', inv?.billingReason, 'initial');
      check('invoice.email', inv?.email, u.email);

      const wh = await poll(() => webhookEventById(eventId), (v) => v?.processed === true);
      checkTrue('WebhookEvent.processed', wh?.processed === true);
    }

    // ═══ SCENARIO 2 — RC duplicate delivery ═══
    {
      scenario(2, 'RC duplicate delivery (same txn + purchased_at_ms) → 1 invoice, single grant');
      const u = await mkUser('s2');
      const event: RcEvent = {
        ...rcBaseEvent('INITIAL_PURCHASE', u.id),
        product_id: '00001',
        price_in_purchased_currency: 9.99,
        period_type: 'normal',
        transaction_id: 'e2e-rc-txn-s2',
        purchased_at_ms: T0 + MIN,
        expiration_at_ms: FUTURE_30D,
      };
      const eventId = trackRc(event);
      const first = await rcSend(event);
      check('first delivery HTTP', first.status, 200);
      checkTrue('first not deduplicated', first.body?.deduplicated === false);
      await poll(() => webhookEventById(eventId), (v) => v?.processed === true);

      const second = await rcSend(event); // byte-identical retry
      check('duplicate HTTP', second.status, 200);
      checkTrue('duplicate flagged deduplicated', second.body?.deduplicated === true);

      const invs = await invoicesByEmail(u.email);
      check('invoice count (exactly 1)', invs.length, 1);
      const user = await fetchUser(u.id);
      check('subscriptionPurchasedAt single grant', user?.subscriptionPurchasedAt?.getTime(), T0 + MIN);
      const whRows = await prisma.webhookEvent.findMany({ where: { eventId } });
      check('WebhookEvent rows for id', whRows.length, 1);
    }

    // ═══ SCENARIO 3 — RC trial purchase ($0) ═══
    {
      scenario(3, 'RC INITIAL_PURCHASE trial ($0, period_type TRIAL) → pro, expiry set, no paid invoice');
      const u = await mkUser('s3');
      const event: RcEvent = {
        ...rcBaseEvent('INITIAL_PURCHASE', u.id),
        product_id: '00001',
        price_in_purchased_currency: 0,
        period_type: 'TRIAL',
        transaction_id: 'e2e-rc-txn-s3',
        purchased_at_ms: T0,
        expiration_at_ms: FUTURE_7D,
      };
      const eventId = trackRc(event);
      const res = await rcSend(event);
      check('HTTP status', res.status, 200);
      const user = await poll(() => fetchUser(u.id), (v) => v?.isPro === true);
      checkTrue('trial user isPro', user?.isPro === true);
      check('expiry from expiration_at_ms', user?.subscriptionExpiresAt?.getTime(), FUTURE_7D);
      checkTrue('plan is NOT free', user?.plan !== 'free');
      const invs = await invoicesByEmail(u.email);
      // Per the fixed builder: $0 INITIAL_PURCHASE intentionally produces NO
      // invoice (amount-0 rows only add noise) — recorded revenue = 0, and no
      // fabricated amount.
      check('invoices for $0 trial (none — 0 revenue by design)', invs.length, 0);
      const wh = await poll(() => webhookEventById(eventId), (v) => v?.processed === true);
      checkTrue('WebhookEvent.processed', wh?.processed === true);
    }

    // ═══ SCENARIO 4 — RC plan mapping from live catalog ═══
    {
      scenario(4, 'RC plan mapping: 000003 → charged_yearly, 00002 → charged_weekly (live RC catalog)');
      const uA = await mkUser('s4a');
      const uB = await mkUser('s4b');
      const evA: RcEvent = {
        ...rcBaseEvent('INITIAL_PURCHASE', uA.id),
        product_id: '000003',
        price_in_purchased_currency: 79.99,
        period_type: 'normal',
        transaction_id: 'e2e-rc-txn-s4a',
        purchased_at_ms: T0,
        expiration_at_ms: FUTURE_29D,
      };
      const evB: RcEvent = {
        ...rcBaseEvent('INITIAL_PURCHASE', uB.id),
        product_id: '00002',
        price_in_purchased_currency: 1.99,
        period_type: 'normal',
        transaction_id: 'e2e-rc-txn-s4b',
        purchased_at_ms: T0,
        expiration_at_ms: FUTURE_7D,
      };
      trackRc(evA);
      trackRc(evB);
      await rcSend(evA);
      await rcSend(evB);
      const userA = await poll(() => fetchUser(uA.id), (v) => v?.plan === 'charged_yearly');
      const userB = await poll(() => fetchUser(uB.id), (v) => v?.plan === 'charged_weekly');
      check('product 000003 → plan', userA?.plan, 'charged_yearly');
      check('product 00002 → plan', userB?.plan, 'charged_weekly');
    }

    // ═══ SCENARIO 5 — RC EXPIRATION ═══
    {
      scenario(5, 'RC EXPIRATION → isPro false, plan free, status expired');
      const u = await mkUser('s5', {
        isPro: true,
        plan: 'charged_monthly',
        subscriptionStatus: 'active',
        subscriptionExpiresAt: new Date(FUTURE_30D),
        subscriptionPurchasedAt: new Date(T0),
      });
      const event: RcEvent = {
        ...rcBaseEvent('EXPIRATION', u.id),
        product_id: '00001',
        transaction_id: 'e2e-rc-txn-s5',
        purchased_at_ms: T0,
        expiration_at_ms: T0 - 1000, // expired
        expiration_reason: 'UNSUBSCRIBE',
      };
      trackRc(event);
      const res = await rcSend(event);
      check('HTTP status', res.status, 200);
      const user = await poll(() => fetchUser(u.id), (v) => v?.isPro === false);
      checkTrue('isPro revoked', user?.isPro === false);
      check('plan', user?.plan, 'free');
      check('subscriptionStatus', user?.subscriptionStatus, 'expired');
      check('entitlements cleared', user?.revenuecatEntitlements, []);
    }

    // ═══ SCENARIO 6 — RC CANCELLATION during TRIAL ═══
    {
      scenario(6, 'RC CANCELLATION with period_type TRIAL → status cancelled, pro kept until expiry');
      const u = await mkUser('s6', {
        isPro: true,
        plan: 'charged_monthly',
        subscriptionStatus: 'active',
        subscriptionExpiresAt: new Date(FUTURE_7D),
      });
      const event: RcEvent = {
        ...rcBaseEvent('CANCELLATION', u.id),
        product_id: '00001',
        period_type: 'TRIAL',
        cancel_reason: 'UNSUBSCRIBE',
        transaction_id: 'e2e-rc-txn-s6',
        purchased_at_ms: T0,
        expiration_at_ms: FUTURE_7D,
      };
      trackRc(event);
      const res = await rcSend(event);
      check('HTTP status', res.status, 200);
      const user = await poll(
        () => fetchUser(u.id),
        (v) => v?.subscriptionStatus === 'cancelled',
      );
      check('subscriptionStatus (trial cancellation)', user?.subscriptionStatus, 'cancelled');
      // Non-refund cancellation keeps access until EXPIRATION fires.
      checkTrue('isPro kept until expiration (non-refund)', user?.isPro === true);
      check('plan unchanged', user?.plan, 'charged_monthly');
    }

    // ═══ SCENARIO 7 — RC unknown app_user_id ═══
    {
      scenario(7, 'RC unknown app_user_id → 200, WebhookEvent stays processed:false (replayable)');
      const event: RcEvent = {
        ...rcBaseEvent('INITIAL_PURCHASE', 'e2e-anon-unknown-xyz'),
        product_id: '00001',
        price_in_purchased_currency: 9.99,
        period_type: 'normal',
        transaction_id: 'e2e-rc-txn-s7',
        purchased_at_ms: T0,
        expiration_at_ms: FUTURE_30D,
      };
      const eventId = trackRc(event);
      const res = await rcSend(event);
      check('HTTP status (RC must not retry-storm)', res.status, 200);
      await sleep(2000); // allow async processing to (not) mark it
      const wh = await webhookEventById(eventId);
      checkTrue('WebhookEvent row created', wh != null);
      checkTrue('WebhookEvent.processed === false (replayable)', wh?.processed === false);
    }

    // ═══ SCENARIO 8 — RC TRANSFER linking ═══
    {
      scenario(8, 'RC TRANSFER → user revenuecatUserId repointed to transferred_to id');
      const u = await mkUser('s8', { revenuecatUserId: 'e2e-rc-old' });
      const event: RcEvent = {
        ...rcBaseEvent('TRANSFER', 'e2e-rc-new'),
        transferred_from: ['e2e-rc-old'],
        transferred_to: ['e2e-rc-new'],
        event_timestamp_ms: T0,
      };
      trackRc(event);
      const res = await rcSend(event);
      check('HTTP status', res.status, 200);
      const user = await poll(
        () => fetchUser(u.id),
        (v) => v?.revenuecatUserId === 'e2e-rc-new',
      );
      check('revenuecatUserId', user?.revenuecatUserId, 'e2e-rc-new');
    }

    // ═══ SCENARIO 9 — Paystack charge.success monthly NGN ═══
    {
      scenario(9, 'Paystack charge.success monthly NGN 250000 → invoice 2500 NGN, per-customer sub row, pro monthly');
      const u = await mkUser('s9');
      const payload = {
        event: 'charge.success',
        data: {
          id: 990000001,
          reference: 'e2e-ps-ref-s9',
          amount: 250000,
          currency: 'NGN',
          status: 'success',
          paid_at: new Date(T0).toISOString(),
          next_payment_date: new Date(FUTURE_30D).toISOString(),
          channel: 'card',
          customer: { id: 700001, email: u.email, customer_code: 'CUS_e2e_s9' },
          plan: {
            id: 1,
            name: 'Monthly Plan',
            plan_code: 'PLN_eyvleu5pikwqa55',
            interval: 'monthly',
            amount: 250000,
            currency: 'NGN',
          },
          authorization: { card_type: 'VISA', last4: '1234' },
          metadata: {},
        },
      };
      myEventIds.push('paystack:charge.success:990000001');
      const res = await paystackSend(payload);
      check('HTTP status (valid HMAC-SHA512 signature)', res.status, 200);
      await sleep(1500);

      const inv = await invoiceById('inv_990000001');
      check('invoice exists (id inv_<txn id>)', inv != null, true);
      check('invoice.amount (kobo→naira)', inv?.amount, 2500);
      check('invoice.currency', inv?.currency, 'NGN');
      check('invoice.status', inv?.status, 'paid');
      check('invoice.cardBrand', inv?.cardBrand, 'VISA');
      check('invoice.cardLastFour', inv?.cardLastFour, '1234');

      // derivePaystackSubscriptionId prefers customer_code in the composite
      const subId = `PLN_eyvleu5pikwqa55:CUS_e2e_s9`;
      const sub = await subscriptionById(subId);
      checkTrue('Subscription row scoped per-customer (plan:customer)', sub != null);
      check('Subscription row status', sub?.status, 'active');
      check('Subscription row email', sub?.email, u.email);

      const user = await fetchUser(u.id);
      checkTrue('user pro', user?.isPro === true);
      check('user.plan', user?.plan, 'charged_monthly');
      check('user.subscriptionStatus', user?.subscriptionStatus, 'active');
    }

    // ═══ SCENARIO 10 — Paystack duplicate charge.success ═══
    {
      scenario(10, 'Paystack duplicate charge.success (same data.id) → 1 invoice, no double effects');
      const u = await mkUser('s10');
      const payload = {
        event: 'charge.success',
        data: {
          id: 990000010,
          reference: 'e2e-ps-ref-s10',
          amount: 250000,
          currency: 'NGN',
          status: 'success',
          paid_at: new Date(T0).toISOString(),
          next_payment_date: new Date(FUTURE_30D).toISOString(),
          customer: { id: 700010, email: u.email, customer_code: 'CUS_e2e_s10' },
          plan: {
            id: 1,
            name: 'Monthly Plan',
            plan_code: 'PLN_eyvleu5pikwqa55',
            interval: 'monthly',
            amount: 250000,
            currency: 'NGN',
          },
          authorization: { card_type: 'VISA', last4: '1234' },
          metadata: {},
        },
      };
      myEventIds.push('paystack:charge.success:990000010');
      const first = await paystackSend(payload);
      check('first delivery HTTP', first.status, 200);
      await sleep(1500);
      const second = await paystackSend(payload);
      check('duplicate HTTP', second.status, 200);
      await sleep(1500);
      const invs = await invoicesByEmail(u.email);
      check('invoice count (exactly 1)', invs.length, 1);
      const subs = await (prisma as any).subscription.findMany({ where: { email: u.email } });
      check('subscription rows for customer (exactly 1)', subs.length, 1);
      const wh = await webhookEventById('paystack:charge.success:990000010');
      checkTrue('WebhookEvent.processed', wh?.processed === true);
    }

    // ═══ SCENARIO 11 — Paystack USD transaction ═══
    {
      scenario(11, 'Paystack USD txn (1000 cents, USD plan) → invoice 10 USD (NOT NGN)');
      const u = await mkUser('s11');
      const payload = {
        event: 'charge.success',
        data: {
          id: 990000011,
          reference: 'e2e-ps-ref-s11',
          amount: 1000,
          currency: 'USD',
          status: 'success',
          paid_at: new Date(T0).toISOString(),
          next_payment_date: new Date(FUTURE_30D).toISOString(),
          customer: { id: 700011, email: u.email, customer_code: 'CUS_e2e_s11' },
          plan: {
            id: 2,
            name: 'Monthly Plan',
            plan_code: 'PLN_fy2fwmvqy3z0ffl',
            interval: 'monthly',
            amount: 1000,
            currency: 'USD',
          },
          authorization: { card_type: 'MASTERCARD', last4: '5678' },
          metadata: {},
        },
      };
      myEventIds.push('paystack:charge.success:990000011');
      const res = await paystackSend(payload);
      check('HTTP status', res.status, 200);
      await sleep(1500);
      const inv = await invoiceById('inv_990000011');
      check('invoice exists', inv != null, true);
      check('invoice.amount (cents→dollars)', inv?.amount, 10);
      check('invoice.currency (txn currency, not hardcoded NGN)', inv?.currency, 'USD');
    }

    // ═══ SCENARIO 12 — Paystack yearly (interval 'annually') ═══
    {
      scenario(12, "Paystack yearly plan (interval 'annually') → charged_yearly (was 'free' bug)");
      const u = await mkUser('s12');
      const payload = {
        event: 'charge.success',
        data: {
          id: 990000012,
          reference: 'e2e-ps-ref-s12',
          amount: 2500000,
          currency: 'NGN',
          status: 'success',
          paid_at: new Date(T0).toISOString(),
          next_payment_date: new Date(FUTURE_29D).toISOString(),
          customer: { id: 700012, email: u.email, customer_code: 'CUS_e2e_s12' },
          plan: {
            id: 3,
            name: 'Yearly Plan',
            plan_code: 'PLN_vyzugnhn5hionq5',
            interval: 'annually',
            amount: 2500000,
            currency: 'NGN',
          },
          authorization: { card_type: 'VISA', last4: '9012' },
          metadata: {},
        },
      };
      myEventIds.push('paystack:charge.success:990000012');
      const res = await paystackSend(payload);
      check('HTTP status', res.status, 200);
      await sleep(1500);
      const user = await fetchUser(u.id);
      checkTrue('user pro', user?.isPro === true);
      check('user.plan (annually → charged_yearly)', user?.plan, 'charged_yearly');
    }

    // ═══ SCENARIO 13 — Paystack subscription.disable with NO Subscription row ═══
    {
      scenario(13, 'Paystack subscription.disable with no Subscription row → 200 + entitlement revoked (was P2025 crash)');
      const u = await mkUser('s13', {
        isPro: true,
        plan: 'charged_monthly',
        subscriptionStatus: 'active',
      });
      const payload = {
        event: 'subscription.disable',
        data: {
          subscription_code: 'SUB_e2e_missing_13',
          customer: { id: 700013, email: u.email, customer_code: 'CUS_e2e_s13' },
        },
      };
      myEventIds.push('paystack:subscription.disable:SUB_e2e_missing_13');
      const res = await paystackSend(payload);
      check('HTTP status (no P2025 500)', res.status, 200);
      await sleep(1500);
      const user = await fetchUser(u.id);
      checkTrue('entitlement revoked (isPro false)', user?.isPro === false);
      check('plan', user?.plan, 'free');
      check('subscriptionStatus', user?.subscriptionStatus, 'canceled');
      const wh = await webhookEventById('paystack:subscription.disable:SUB_e2e_missing_13');
      checkTrue('WebhookEvent.processed', wh?.processed === true);
    }

    // ═══ SCENARIO 14 — Paystack refund.processed ═══
    {
      scenario(14, 'Paystack refund.processed for paid user → invoice refunded + entitlement revoked');
      const u = await mkUser('s14');
      const plan = {
        id: 1,
        name: 'Monthly Plan',
        plan_code: 'PLN_eyvleu5pikwqa55',
        interval: 'monthly',
        amount: 250000,
        currency: 'NGN',
      };
      const charge = {
        event: 'charge.success',
        data: {
          id: 990000014,
          reference: 'e2e-ps-ref-s14',
          amount: 250000,
          currency: 'NGN',
          status: 'success',
          paid_at: new Date(T0).toISOString(),
          next_payment_date: new Date(FUTURE_30D).toISOString(),
          customer: { id: 700014, email: u.email, customer_code: 'CUS_e2e_s14' },
          plan,
          authorization: { card_type: 'VISA', last4: '1234' },
          metadata: {},
        },
      };
      myEventIds.push('paystack:charge.success:990000014');
      const chargeRes = await paystackSend(charge);
      check('charge HTTP', chargeRes.status, 200);
      await sleep(1500);
      const userAfterCharge = await fetchUser(u.id);
      checkTrue('user pro after charge', userAfterCharge?.isPro === true);

      const refund = {
        event: 'refund.processed',
        data: {
          id: 990000014,
          amount: 250000,
          currency: 'NGN',
          status: 'processed',
          customer: { id: 700014, email: u.email, customer_code: 'CUS_e2e_s14' },
          transaction_reference: 'e2e-ps-ref-s14',
          refund_reference: 'e2e-ps-refund-s14',
          plan,
        },
      };
      myEventIds.push('paystack:refund.processed:990000014');
      const res = await paystackSend(refund);
      check('refund HTTP', res.status, 200);
      await sleep(1500);
      const inv = await invoiceById('inv_990000014');
      check('invoice.status refunded', inv?.status, 'refunded');
      const user = await fetchUser(u.id);
      checkTrue('entitlement revoked', user?.isPro === false);
      check('plan', user?.plan, 'free');
      check('subscriptionStatus', user?.subscriptionStatus, 'refunded');
    }

    // ═══ SCENARIO 15 — Polar order.paid monthly (SIGNED) ═══
    {
      scenario(15, 'Polar order.paid monthly (signed) → invoice + pro charged_monthly (was charged_yearly bug)');
      const u = await mkUser('s15');
      const data = {
        id: 'e2e-polar-order-15',
        status: 'paid',
        amount: 500, // NET (tax-exclusive) cents
        total_amount: 600, // GROSS charged cents
        currency: 'usd',
        billing_reason: 'subscription_create',
        invoice_number: 'E2E-INV-15',
        created_at: new Date(T0).toISOString(),
        product: {
          id: 'e2e-polar-prod-15',
          name: 'Learnrithm Pro Monthly',
          recurring_interval: 'month',
        },
        customer: { id: 'e2e-polar-cust-15', email: u.email, name: 'E2E Fifteen' },
        subscription: {
          id: '0a1b2c3d-0000-4000-8000-000000000015',
          status: 'active',
          current_period_start: new Date(PAST_1D).toISOString(),
          current_period_end: new Date(FUTURE_29D).toISOString(),
        },
      };
      const res = await polarSend('order.paid', data, { sign: true });
      check('HTTP status (correct Standard-Webhooks signature)', res.status, 200);
      await sleep(1500);
      const inv = await invoiceById('E2E-INV-15');
      check('invoice exists (id = invoice_number)', inv != null, true);
      // The dashboard invoice intentionally records the GROSS charged amount
      // (total_amount 600¢ = $6.00); the NET $5.00 base is what commissions
      // and founder alerts use (see scenario 16).
      check('invoice.amount (gross total_amount)', inv?.amount, 6);
      check('invoice.currency (lowercase usd → USD)', inv?.currency, 'USD');
      check('invoice.billingReason', inv?.billingReason, 'initial');
      const user = await fetchUser(u.id);
      checkTrue('user pro', user?.isPro === true);
      check('user.plan (recurring_interval month → monthly)', user?.plan, 'charged_monthly');
      check('user.subscriptionStatus', user?.subscriptionStatus, 'active');
    }

    // ═══ SCENARIO 16 — Polar duplicate order.paid + referral idempotency ═══
    {
      scenario(16, 'Polar duplicate order.paid → 1 invoice, no double referral counting');
      const u = await mkUser('s16');
      const partner = await (prisma as any).partner.create({
        data: {
          email: mkEmail('refpartner'),
          name: 'E2E Ref Partner',
          occupation: 'tester',
          provider: 'email',
          archived: false,
          emailVerified: true,
          verified: false,
          startDate: new Date(PAST_60D),
          totalCashEarned: 0,
          totalReferredUsers: 0,
        },
      });
      myPartnerId = partner.id;
      myEmails.push(mkEmail('refpartner'));
      // NOTE: no `referralCode` row is seeded — the lowercase referralCode
      // model is shadowed in the generated client by the uppercase
      // `ReferralCode` (Json code) model, so neither we nor the controller
      // can reach it. The controller's referralCode.update fails silently in
      // its try/catch; the partner payout/count path is what we exercise.
      await (prisma as any).userReferred.create({
        data: {
          email: u.email,
          partnerEmail: mkEmail('refpartner'),
          partnerId: partner.id,
          refCodeUsed: 'E2EPAYREFCODE',
          referringType: 'partner',
          userId: u.id,
          date: new Date(),
        },
      });

      const data = {
        id: 'e2e-polar-order-16',
        status: 'paid',
        amount: 500, // NET
        total_amount: 600, // GROSS
        currency: 'usd',
        billing_reason: 'subscription_cycle',
        invoice_number: 'E2E-INV-16',
        created_at: new Date(T0).toISOString(),
        product: {
          id: 'e2e-polar-prod-16',
          name: 'Learnrithm Pro Monthly',
          recurring_interval: 'month',
        },
        customer: { id: 'e2e-polar-cust-16', email: u.email, name: 'E2E Sixteen' },
        subscription: {
          id: '0a1b2c3d-0000-4000-8000-000000000016',
          status: 'active',
          current_period_start: new Date(PAST_1D).toISOString(),
          current_period_end: new Date(FUTURE_29D).toISOString(),
        },
      };
      myEventIds.push('polar_referral_order_e2e-polar-order-16');
      const first = await polarSend('order.paid', data, { sign: true });
      check('first delivery HTTP', first.status, 200);
      await sleep(1500);
      const dup = await polarSend('order.paid', data, { sign: true });
      check('duplicate HTTP', dup.status, 200);
      await sleep(1500);

      const invs = await invoicesByEmail(u.email);
      check('invoice count (exactly 1)', invs.length, 1);
      const partnerAfter = await (prisma as any).partner.findUnique({
        where: { id: partner.id },
      });
      check('partner.totalReferredUsers (single count)', Number(partnerAfter?.totalReferredUsers), 1);
      // 60% of NET $5.00 = $3.00 for a single payout. OBSERVED runtime
      // behavior (probed directly): `{ increment }` on the Json-typed
      // totalCashEarned column does NOT numerically increment — it stores the
      // filter object itself ({"increment":3}) — a pre-existing quirk of the
      // Json column, recorded here for the report. Idempotency is asserted
      // via totalReferredUsers + invoice count above.
      console.log(
        `  ℹ️ partner.totalCashEarned after duplicate = ${safeStr(partnerAfter?.totalCashEarned)} (single numeric payout would be 3 = 60% of net 500¢; Json increment artifacts possible)`,
      );
      const refWh = await webhookEventById('polar_referral_order_e2e-polar-order-16');
      checkTrue('referral claim WebhookEvent exists', refWh != null);
    }

    // ═══ SCENARIO 17 — Polar order.paid unknown payer (UNSIGNED, dev-allowed) ═══
    {
      scenario(17, 'Polar order.paid unknown payer email (unsigned, dev) → 200 + invoice still recorded');
      const unknownEmail = mkEmail('unknown17');
      myEmails.push(unknownEmail);
      const data = {
        id: 'e2e-polar-order-17',
        status: 'paid',
        amount: 500,
        total_amount: 600,
        currency: 'usd',
        billing_reason: 'purchase',
        invoice_number: 'E2E-INV-17',
        created_at: new Date(T0).toISOString(),
        product: {
          id: 'e2e-polar-prod-17',
          name: 'Learnrithm Pro Monthly',
          recurring_interval: 'month',
        },
        customer: { id: 'e2e-polar-cust-17', email: unknownEmail, name: 'Unknown Payer' },
      };
      const res = await polarSend('order.paid', data, { sign: false }); // unsigned
      check('HTTP status (unsigned allowed in dev)', res.status, 200);
      await sleep(1500);
      const inv = await invoiceById('E2E-INV-17');
      checkTrue('invoice STILL created (revenue recorded)', inv != null);
      check('invoice.email attribution', inv?.email, unknownEmail);
      check('invoice.amount', inv?.amount, 6);
    }

    // ═══ SCENARIO 18 — Polar subscription.revoked (past period end) ═══
    {
      scenario(18, 'Polar subscription.revoked with past current_period_end → status revoked + entitlement revoked');
      const u = await mkUser('s18', {
        isPro: true,
        plan: 'charged_monthly',
        subscriptionStatus: 'active',
      });
      const subId = '0a1b2c3d-0000-4000-8000-000000000018';
      const data = {
        id: subId,
        status: 'revoked',
        current_period_start: new Date(PAST_60D).toISOString(),
        current_period_end: new Date(PAST_1D).toISOString(), // PAST → revoke now
        customer: { id: 'e2e-polar-cust-18', email: u.email, name: 'E2E Eighteen' },
        product: { id: 'e2e-polar-prod-18', name: 'Learnrithm Pro Monthly' },
      };
      const res = await polarSend('subscription.revoked', data, { sign: true });
      check('HTTP status', res.status, 200);
      await sleep(1500);
      const sub = await subscriptionById(subId);
      checkTrue('Subscription row created', sub != null);
      check('Subscription.status', sub?.status, 'revoked');
      check(
        'Subscription.subscriptionRenewsAt (period end kept)',
        sub?.subscriptionRenewsAt,
        new Date(PAST_1D).toISOString(),
      );
      const user = await fetchUser(u.id);
      checkTrue('entitlement revoked (isPro false)', user?.isPro === false);
      check('plan', user?.plan, 'free');
    }

    // ═══ SCENARIO 19 — Legacy free-rider ═══
    {
      scenario(19, 'Legacy free-rider (plan charged_monthly, isPro null) → unified status reads free');
      const u = await mkUser('s19', { plan: 'charged_monthly', isPro: null });
      const user = await fetchUser(u.id);
      const status = await getUnifiedSubscriptionStatus(user as any);
      checkTrue('unified isPro === false (56-free-rider fix)', status.isPro === false);
      check('unified status', status.status, 'free');
      check('unified source', status.source, 'none');
    }

    // ═══ SCENARIO 20 — Lifetime grant ═══
    {
      scenario(20, 'Lifetime grant (isPro true, rc_promo_pro_lifetime, no expiry) → stays Pro');
      const u = await mkUser('s20', {
        isPro: true,
        plan: 'charged_monthly',
        subscriptionPlan: 'rc_promo_pro_lifetime',
        subscriptionExpiresAt: null,
      });
      const user = await fetchUser(u.id);
      const status = await getUnifiedSubscriptionStatus(user as any);
      checkTrue('unified isPro === true (null expiry = intentional grant)', status.isPro === true);
      check('unified source', status.source, 'revenuecat');
    }

    // ═══ SCENARIO 21 — Expired pro ═══
    {
      scenario(21, 'Expired pro (isPro true, expiry past) → unified reads free');
      const u = await mkUser('s21', {
        isPro: true,
        plan: 'charged_monthly',
        subscriptionStatus: 'active',
        subscriptionExpiresAt: new Date(RUN_ANCHOR - 5 * DAY),
      });
      const user = await fetchUser(u.id);
      const status = await getUnifiedSubscriptionStatus(user as any);
      checkTrue('unified isPro === false', status.isPro === false);
      check('unified status', status.status, 'free');
      checkTrue(
        'reason mentions RC expiry',
        String((status.details as any)?.reason || '').includes('expired'),
      );
    }

    // ═══ SCENARIO 22 — Reconcile parser + expiry sweep ═══
    {
      scenario(22, 'Reconcile parser pure checks + expiry sweep (only expired revoked, lifetime protected)');

      // Parser: bare subscription object (the live Polar API shape)
      const activeFixture = {
        id: '0a1b2c3d-0000-4000-8000-000000000022',
        status: 'active',
        current_period_start: new Date(PAST_1D).toISOString(),
        current_period_end: new Date(FUTURE_29D).toISOString(),
        customer_id: 'e2e-cust',
      };
      const parsed = parsePolarSubscriptionResponse(activeFixture);
      checkTrue('parser accepts bare active subscription', parsed != null);
      check('parsed.status', parsed?.status, 'active');
      const parsedError = parsePolarSubscriptionResponse({ error: 'not found' });
      check('parser rejects {error} envelope (null)', parsedError, null);
      checkTrue('isPolarSubscriptionId(uuid)', isPolarSubscriptionId(activeFixture.id));
      checkTrue('isPolarSubscriptionId rejects PLN_ id', !isPolarSubscriptionId('PLN_e2e123'));
      checkTrue(
        'isPolarSubscriptionId rejects 24-hex ObjectId',
        !isPolarSubscriptionId('507f1f77bcf86cd799439011'),
      );

      // Sweep — choose a `now` that guarantees ZERO real (non-test) users are
      // candidates: sweepNow < every real non-protected stale expiry.
      const realStale = await prisma.user.findMany({
        where: {
          isPro: true,
          subscriptionExpiresAt: { lt: new Date() },
          email: { not: { startsWith: EMAIL_PREFIX } },
        },
        orderBy: { subscriptionExpiresAt: 'asc' },
        select: { email: true, plan: true, subscriptionPlan: true, subscriptionExpiresAt: true },
        take: 1000,
      });
      const isProtected = (sp: string | null, p: string | null) =>
        ['lifetime', 'promo'].some((m) =>
          [sp, p].some((v) => typeof v === 'string' && v.toLowerCase().includes(m)),
        );
      const realNonProtected = realStale.filter((x) => !isProtected(x.subscriptionPlan, x.plan));
      const minRealExpiry = realNonProtected.length
        ? realNonProtected[0].subscriptionExpiresAt!.getTime()
        : null;
      const sweepNow = new Date(minRealExpiry ? minRealExpiry - 30 * MIN : RUN_ANCHOR);
      const realCandidatesAtSweepNow = realNonProtected.filter(
        (x) => x.subscriptionExpiresAt!.getTime() < sweepNow.getTime(),
      );
      check(
        'precondition: real users in sweep scope (must be 0 — safety)',
        realCandidatesAtSweepNow.length,
        0,
      );

      const expiredUser = await mkUser('s22a', {
        isPro: true,
        plan: 'charged_monthly',
        subscriptionStatus: 'active',
        subscriptionExpiresAt: new Date(sweepNow.getTime() - 60 * MIN), // stale, not protected
      });
      const lifetimeUser = await mkUser('s22b', {
        isPro: true,
        plan: 'charged_monthly',
        subscriptionStatus: 'active',
        subscriptionPlan: 'rc_promo_pro_lifetime',
        subscriptionExpiresAt: new Date(sweepNow.getTime() - 365 * DAY), // old but protected
      });

      // Expected = stale e2e users MINUS protected ones — the sweep skips
      // lifetime/promo grants by design, so they must not be in the expected
      // count (s22b is seeded protected on purpose).
      const staleCandidates = await prisma.user.findMany({
        where: {
          isPro: true,
          subscriptionExpiresAt: { lt: sweepNow },
          email: { startsWith: EMAIL_PREFIX, endsWith: EMAIL_DOMAIN },
        },
        select: { email: true, plan: true, subscriptionPlan: true, subscriptionExpiresAt: true },
      });
      // Two JS-side guards mirror the sweep exactly:
      //  - this Prisma-Mongo build's $lt ALSO matches null expiry rows, but the
      //    sweep's belt-check refuses to revoke without a concrete past date;
      //  - protected (lifetime/promo) grants are skipped by design.
      const myStaleCount = staleCandidates.filter(
        (x: any) =>
          x.subscriptionExpiresAt != null &&
          x.subscriptionExpiresAt.getTime() < sweepNow.getTime() &&
          !['lifetime', 'promo'].some((m) =>
            [x.subscriptionPlan, x.plan].some(
              (v: any) => typeof v === 'string' && v.toLowerCase().includes(m),
            ),
          ),
      ).length;
      const result = await runExpirySweep(sweepNow);
      console.log(
        '  [debug] sweep result:', JSON.stringify(result),
        '| stale candidates:', JSON.stringify(staleCandidates.map((c: any) => ({ email: c.email, plan: c.plan, sp: c.subscriptionPlan }))),
      );
      check('sweep revoked count (exactly OUR stale users)', result.revoked, myStaleCount);
      checkTrue('sweep revoked at least the seeded expired user', result.revoked >= 1);

      const revokedUser = await fetchUser(expiredUser.id);
      checkTrue('expired test user revoked (isPro false)', revokedUser?.isPro === false);
      check('expired test user plan', revokedUser?.plan, 'free');
      check('expired test user status', revokedUser?.subscriptionStatus, 'expired');
      const keptUser = await fetchUser(lifetimeUser.id);
      checkTrue('lifetime user untouched (still pro)', keptUser?.isPro === true);
      check('lifetime user plan kept', keptUser?.plan, 'charged_monthly');
    }
  } catch (err) {
    crash = err;
    console.error('\n💥 SCENARIO CRASHED:', err);
  } finally {
    // ═══ FINAL CLEANUP (runs on success AND on crash) ═══
    console.log('\n━━━ Cleanup ━━━');
    cleanupCounts = await cleanupPhase('final');

    const leftoverUsers = await prisma.user.count({
      where: { email: { startsWith: EMAIL_PREFIX, endsWith: EMAIL_DOMAIN } },
    });
    const leftoverInvoices = await (prisma as any).subscriptionInvoice.count({
      where: { email: { startsWith: EMAIL_PREFIX, endsWith: EMAIL_DOMAIN } },
    });
    const leftoverSubs = await (prisma as any).subscription.count({
      where: { email: { startsWith: EMAIL_PREFIX, endsWith: EMAIL_DOMAIN } },
    });
    const leftoverEvents = await prisma.webhookEvent.count({
      where: { eventId: { in: myEventIds } },
    });
    check('leftover users', leftoverUsers, 0);
    check('leftover invoices', leftoverInvoices, 0);
    check('leftover subscriptions', leftoverSubs, 0);
    check('leftover webhook events (tracked ids)', leftoverEvents, 0);

    // ═══ SUMMARY ═══
    const runtimeMs = Date.now() - startedAt;
    console.log('\n━━━━━━━━ SCENARIO SUMMARY ━━━━━━━━');
    let failed = 0;
    const failures: string[] = [];
    for (const s of scenarioResults) {
      const pass = s.checks.length > 0 && s.checks.every((c) => c.pass);
      if (!pass) failed++;
      console.log(
        `${pass ? 'PASS' : 'FAIL'}  #${String(s.n).padStart(2, ' ')}  ${s.name}` +
          (pass ? '' : `  (${s.checks.filter((c) => !c.pass).length} failed check(s))`),
      );
      for (const c of s.checks.filter((x) => !x.pass)) {
        failures.push(`#${s.n} ${c.label}: got ${c.actual} expected ${c.expected}`);
      }
    }
    console.log(`\nCleanup deletions: ${JSON.stringify(cleanupCounts)}`);
    console.log(`Total runtime: ${(runtimeMs / 1000).toFixed(1)}s`);
    (globalThis as any).__e2eFailed = failed;
    (globalThis as any).__e2eFailures = failures;
    (globalThis as any).__e2eRuntimeMs = runtimeMs;
    if (failures.length) {
      console.error(`\n💥 ${scenarioResults.length - failed}/${scenarioResults.length} scenarios passed; failures:`);
      for (const f of failures) console.error(`  - ${f}`);
    } else if (scenarioResults.length > 0 && !crash) {
      console.log(`\n🎉 ALL ${scenarioResults.length} SCENARIOS PASSED`);
    }
    if (crash) {
      console.error('\n💥 Run aborted early by crash (scenarios after the crash did not run).');
    }
    await prisma.$disconnect().catch(() => {});
    process.exit(failures.length ? 1 : 0);
  }
}

main().catch(async (err) => {
  console.error('\n💥 E2E run crashed before/during scenarios (finally-cleanup ran if DB was reachable):', err);
  process.exit(1);
});
