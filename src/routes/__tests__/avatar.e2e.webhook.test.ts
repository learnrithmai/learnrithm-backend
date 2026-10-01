/**
 * END-TO-END HTTP acceptance suite (Plan Task 7b, half 2) — avatar-tutor
 * credit side effects of the REAL RevenueCat webhook route. Real route, real
 * auth middleware, real MongoDB, real credit ledger — zero mocks. Crafted RC
 * v1 events are POSTed over HTTP exactly like RevenueCat delivers them.
 *
 * Surface under test:
 *   POST /api/webhooks/revenuecat   (src/routes/webhooks/revenuecat.ts,
 *   mounted exactly as src/server.ts mounts it)
 *
 * Boot strategy (copied from examBank.e2e.test.ts):
 *   - MongoMemoryReplSet (wiredTiger, binary pinned 5.0.28, launchTimeout
 *     60000); DATABASE_URL rewritten BEFORE any Prisma import — all module
 *     imports dynamic, type-only `typeof import(...)` annotations.
 *   - REVENUECAT_WEBHOOK_AUTH_HEADER is set before import: the route's auth
 *     middleware compares the RAW Authorization header (no Bearer prefix)
 *     against that env var, byte for byte.
 *   - REVENUECAT_PROJECT_ID / REVENUECAT_V2_SECRET_KEY are deleted so the
 *     product-duration cache degrades instantly offline instead of dialing
 *     the real RevenueCat API from a test.
 *
 * Event delivery contract: the route responds 200 as soon as the event is
 * durably enqueued (WebhookEvent row) and THEN processes it in the same
 * request handler. These tests poll WebhookEvent.processed === true before
 * asserting any side effect, so they observe the settled state, not a race.
 *
 * Matrix rows under test (8-17, one test each, plus the auth gate):
 *   auth. missing/wrong Authorization header        → 401
 *   8.  NON_RENEWING_PURCHASE credits_10            → +10, PURCHASE rc:credits_10
 *   9.  NON_RENEWING_PURCHASE credits_150           → +150, PURCHASE rc:credits_150
 *   10. NON_RENEWING_PURCHASE some_other_pack       → no credit change
 *   11. first non-trial INITIAL_PURCHASE            → +10 welcome GRANT
 *   12. trial INITIAL_PURCHASE (period_type TRIAL)  → no welcome
 *   13. repeat non-trial INITIAL_PURCHASE           → still exactly 1 welcome
 *   14. RENEWAL                                     → no credit change
 *   15. REFUND credits_10, unspent balance ≥ 10     → −10 clawback, no shortfall
 *   16. REFUND credits_10 after partial spend       → floors at 0 + shortfall row
 *   17. REFUND monthlyafrica (subscription product) → no clawback, no change
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import request from 'supertest';
import express from 'express';
import type { Express } from 'express';

// ── Infra handles (Prisma-touching imports are dynamic, after env boot) ──────
let prisma: typeof import('@/config/db/prisma').default;
let rcRouter: typeof import('@/routes/webhooks/revenuecat').default;
let mongod: MongoMemoryReplSet;
let app: Express;

/** Raw shared secret the route's auth middleware expects in Authorization. */
const RC_WEBHOOK_SECRET = 'e2e-rc-webhook-secret';

// ── Fixtures ─────────────────────────────────────────────────────────────────
const EMAIL_PREFIX = 'e2etest-avatar-webhook-';
const unique = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const seededUserIds = new Set<string>();
const seededEmails = new Set<string>();
let txCounter = 0;

/** Fresh user per matrix row — rows must not contaminate each other's ledgers
 *  (especially the one-time welcome guard). */
async function seedUser(label: string, opts: { credits?: number } = {}) {
  const email = `${EMAIL_PREFIX}${label}-${unique()}@test.com`;
  const now = new Date();
  const user = await prisma.user.create({
    data: {
      email,
      name: `Avatar Webhook E2E ${label}`,
      method: 'email',
      plan: 'free',
      isVerified: true,
      isPro: false,
      archived: false,
      createdAt: now,
      lastLogin: now,
      revenuecatEntitlements: [],
    },
  });
  seededUserIds.add(user.id);
  seededEmails.add(email);

  if (opts.credits && opts.credits > 0) {
    // Direct rows mirroring grantCredits semantics (cache upsert + ledger row).
    const row = await prisma.userCreditBalance.upsert({
      where: { userId: user.id },
      create: { userId: user.id, balance: opts.credits, lastGrantedAt: now },
      update: { balance: { increment: opts.credits } },
    });
    await prisma.creditLedger.create({
      data: {
        userId: user.id,
        type: 'GRANT',
        amount: opts.credits,
        balanceAfter: row.balance,
        reason: 'seed',
      },
    });
  }
  return user;
}

/** Consume-style spend via direct rows (mirrors consumeCredits semantics). */
async function seedSpend(userId: string, amount: number, reason: string) {
  const res = await prisma.userCreditBalance.updateMany({
    where: { userId, balance: { gte: amount } },
    data: { balance: { decrement: amount } },
  });
  if (res.count !== 1) throw new Error(`seedSpend: insufficient balance for ${userId}`);
  const row = await prisma.userCreditBalance.findUnique({ where: { userId } });
  await prisma.creditLedger.create({
    data: {
      userId,
      type: 'CONSUME',
      amount: -amount,
      balanceAfter: row?.balance ?? 0,
      reason,
    },
  });
}

const balanceOf = (userId: string) =>
  prisma.userCreditBalance
    .findUnique({ where: { userId } })
    .then((r) => r?.balance ?? 0);

const ledgerRows = (userId: string) =>
  prisma.creditLedger.findMany({
    where: { userId },
    orderBy: { createdAt: 'asc' },
  });

/** Build an RC v1 event body with every field the handler destructures. */
function rcEvent(type: string, userId: string, overrides: Record<string, unknown> = {}) {
  const nowMs = Date.now();
  return {
    type,
    app_user_id: userId, // matches User.id (valid ObjectId → the `id` leg of the OR lookup)
    original_app_user_id: userId,
    aliases: null, // RC sends null; handler normalizes
    entitlement_ids: null, // RC sends null on INITIAL_PURCHASE; handler normalizes
    product_id: null,
    expiration_at_ms: nowMs + 30 * 24 * 3600 * 1000,
    purchased_at_ms: nowMs,
    environment: 'SANDBOX', // processed: NODE_ENV is 'development' under vitest
    store: 'PLAY_STORE',
    country_code: 'NG',
    currency: 'USD',
    price: 4.99,
    price_in_purchased_currency: 4.99,
    period_type: 'NORMAL',
    event_timestamp_ms: nowMs,
    transaction_id: `e2etest-tx-${++txCounter}-${unique()}`, // unique → no cross-event dedupe
    ...overrides,
  };
}

/** POST an event like RevenueCat does. */
function postRcEvent(event: Record<string, unknown>, secret = RC_WEBHOOK_SECRET) {
  return request(app)
    .post('/api/webhooks/revenuecat')
    .set('Authorization', secret) // RAW secret — no Bearer prefix
    .send({ api_version: '1.0', event });
}

/**
 * Deliver an event and WAIT for the post-response async processing to finish.
 * The route 200s after enqueueing but processes in the same handler tick —
 * WebhookEvent.processed === true is the completion signal.
 */
async function deliver(event: Record<string, unknown>) {
  const res = await postRcEvent(event);
  expect(res.status).toBe(200);
  expect(res.body.received).toBe(true);
  const eventId = res.body.eventId as string;
  expect(eventId).toBeTruthy();

  const deadline = Date.now() + 15_000;
  let row: { processed: boolean; lastError: string | null } | null = null;
  for (;;) {
    row = await prisma.webhookEvent.findUnique({
      where: { eventId },
      select: { processed: true, lastError: true },
    });
    if (row?.processed) return eventId;
    if (Date.now() > deadline) {
      throw new Error(
        `webhook event ${eventId} (${event.type}) not processed within 15s — lastError: ${row?.lastError ?? '(none)'}`,
      );
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

// ── Infra boot ───────────────────────────────────────────────────────────────
beforeAll(async () => {
  // 1. Real MongoDB replica set (examBank recipe verbatim).
  mongod = await MongoMemoryReplSet.create({
    binary: { version: '5.0.28' }, // pinned to the binary cached in ~/.cache
    // Prisma's deleteMany/createMany wrap transactions → Mongo must be a
    // replica set, exactly like production. wiredTiger is required: the
    // default ephemeralForTest engine rejects the majority read concern
    // Prisma's transactions use (error 148).
    replSet: { count: 1, storageEngine: 'wiredTiger' },
    instanceOpts: [{ launchTimeout: 60000 }],
  });
  process.env.DATABASE_URL = mongod.getUri('learnrithm-avatar-webhook-e2e');

  // 2. Webhook auth secret (compared byte-for-byte against Authorization) —
  //    set before import so nothing can snapshot a different value.
  process.env.REVENUECAT_WEBHOOK_AUTH_HEADER = RC_WEBHOOK_SECRET;
  // Keep the suite offline: without these the product-duration cache degrades
  // to the name heuristic instead of calling api.revenuecat.com.
  delete process.env.REVENUECAT_PROJECT_ID;
  delete process.env.REVENUECAT_V2_SECRET_KEY;

  // 3. Dynamic imports AFTER the env rewrite.
  const [prismaMod, routerMod] = await Promise.all(
    (
      ['../../config/db/prisma', '../../routes/webhooks/revenuecat'] as const
    ).map((s) => import(/* @vite-ignore */ s)),
  );
  prisma = prismaMod.default;
  rcRouter = routerMod.default;

  // 4. Mount EXACTLY like src/server.ts:
  //    app.use('/api/webhooks/revenuecat', express.json(), revenuecatRoutes)
  app = express();
  app.use('/api/webhooks/revenuecat', express.json({ limit: '10mb' }), rcRouter);
}, 240_000);

// ─── Matrix rows ─────────────────────────────────────────────────────────────
describe('RevenueCat webhook → avatar credits — E2E (real route · real auth middleware · real Mongo)', () => {
  afterAll(async () => {
    // Purge every prefixed row this suite owns, then VERIFY zero leftovers.
    await prisma.subscriptionInvoice.deleteMany({
      where: { userId: { in: [...seededUserIds] } },
    });
    await prisma.webhookEvent.deleteMany({
      where: { eventType: { startsWith: 'revenuecat:' } },
    });
    await prisma.creditLedger.deleteMany({ where: { userId: { in: [...seededUserIds] } } });
    await prisma.userCreditBalance.deleteMany({
      where: { userId: { in: [...seededUserIds] } },
    });
    await prisma.user.deleteMany({ where: { email: { in: [...seededEmails] } } });

    const [users, ledger, balances, webhooks, invoices] = await Promise.all([
      prisma.user.count({ where: { email: { startsWith: EMAIL_PREFIX } } }),
      prisma.creditLedger.count({ where: { userId: { in: [...seededUserIds] } } }),
      prisma.userCreditBalance.count({ where: { userId: { in: [...seededUserIds] } } }),
      prisma.webhookEvent.count({ where: { eventType: { startsWith: 'revenuecat:' } } }),
      prisma.subscriptionInvoice.count({ where: { userId: { in: [...seededUserIds] } } }),
    ]);
    expect(users).toBe(0);
    expect(ledger).toBe(0);
    expect(balances).toBe(0);
    expect(webhooks).toBe(0);
    expect(invoices).toBe(0);
  }, 60_000);

  it('auth gate: missing or wrong Authorization header → 401 (raw-secret comparison, no Bearer prefix)', async () => {
    const user = await seedUser('authgate');
    const event = rcEvent('NON_RENEWING_PURCHASE', user.id, { product_id: 'credits_10' });

    const noHeader = await request(app)
      .post('/api/webhooks/revenuecat')
      .send({ api_version: '1.0', event });
    const wrong = await postRcEvent(event, 'definitely-not-the-secret');

    expect(noHeader.status).toBe(401);
    expect(noHeader.body).toEqual({ error: 'Unauthorized' });
    expect(wrong.status).toBe(401);
    expect(wrong.body).toEqual({ error: 'Unauthorized' });
    // Nothing was enqueued or granted.
    expect(await balanceOf(user.id)).toBe(0);
    expect(await prisma.creditLedger.count({ where: { userId: user.id } })).toBe(0);
  }, 30_000);

  it('8. NON_RENEWING_PURCHASE credits_10 → +10 balance, PURCHASE row reason rc:credits_10 (subscription logic untouched)', async () => {
    const user = await seedUser('pack10');
    await deliver(
      rcEvent('NON_RENEWING_PURCHASE', user.id, { product_id: 'credits_10' }),
    );

    expect(await balanceOf(user.id)).toBe(10);
    const rows = await ledgerRows(user.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      type: 'PURCHASE',
      amount: 10,
      balanceAfter: 10,
      reason: 'rc:credits_10',
    });
    // A consumable is NOT a subscription: the pack path early-returns before
    // the isPro/plan writes — the user row must be untouched by them.
    const after = await prisma.user.findUnique({ where: { id: user.id } });
    expect(after?.isPro).toBe(false);
    expect(after?.plan).toBe('free');
    // And no subscription invoice was written for the pack.
    expect(
      await prisma.subscriptionInvoice.count({ where: { userId: user.id } }),
    ).toBe(0);
  }, 30_000);

  it('9. NON_RENEWING_PURCHASE credits_150 → +150 balance, PURCHASE row reason rc:credits_150', async () => {
    const user = await seedUser('pack150');
    await deliver(
      rcEvent('NON_RENEWING_PURCHASE', user.id, { product_id: 'credits_150' }),
    );

    expect(await balanceOf(user.id)).toBe(150);
    const rows = await ledgerRows(user.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      type: 'PURCHASE',
      amount: 150,
      balanceAfter: 150,
      reason: 'rc:credits_150',
    });
  }, 30_000);

  it('10. NON_RENEWING_PURCHASE some_other_pack → NO credit change (unknown product falls through to subscription logic)', async () => {
    const user = await seedUser('otherpack', { credits: 4 });

    await deliver(
      rcEvent('NON_RENEWING_PURCHASE', user.id, { product_id: 'some_other_pack' }),
    );

    // Balance and ledger are untouched — only the seed GRANT row remains.
    expect(await balanceOf(user.id)).toBe(4);
    const rows = await ledgerRows(user.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: 'GRANT', amount: 4, reason: 'seed' });
    // OBSERVED ROUTE BEHAVIOR (documented, not a credit concern): a
    // NON_RENEWING_PURCHASE that matches no `credits_<n>` product falls
    // through into the subscription branch, which flips isPro. The row's
    // requirement — no avatar-credit movement — holds either way.
    const after = await prisma.user.findUnique({ where: { id: user.id } });
    expect(after?.isPro).toBe(true);
  }, 30_000);

  it('11. first non-trial INITIAL_PURCHASE (period_type NORMAL) → +10 welcome GRANT row', async () => {
    const user = await seedUser('welcome');
    await deliver(
      rcEvent('INITIAL_PURCHASE', user.id, {
        product_id: 'monthlyafrica',
        period_type: 'NORMAL',
      }),
    );

    expect(await balanceOf(user.id)).toBe(10);
    const welcome = await prisma.creditLedger.findMany({
      where: { userId: user.id, type: 'GRANT', reason: 'welcome' },
    });
    expect(welcome).toHaveLength(1);
    expect(welcome[0]).toMatchObject({ amount: 10, balanceAfter: 10 });
  }, 30_000);

  it('12. trial INITIAL_PURCHASE (period_type TRIAL) → no welcome grant, no ledger rows at all', async () => {
    const user = await seedUser('trial');
    await deliver(
      rcEvent('INITIAL_PURCHASE', user.id, {
        product_id: 'monthlyafrica',
        period_type: 'TRIAL',
        price: 0,
        price_in_purchased_currency: 0,
      }),
    );

    expect(await balanceOf(user.id)).toBe(0);
    expect(
      await prisma.creditLedger.count({ where: { userId: user.id } }),
    ).toBe(0);
    expect(
      await prisma.creditLedger.findFirst({
        where: { userId: user.id, reason: 'welcome' },
      }),
    ).toBeNull();
  }, 30_000);

  it('13. repeat non-trial INITIAL_PURCHASE → no second welcome (still exactly 1 welcome row)', async () => {
    const user = await seedUser('welcome2');
    await deliver(
      rcEvent('INITIAL_PURCHASE', user.id, {
        product_id: 'monthlyafrica',
        period_type: 'NORMAL',
      }),
    );
    expect(await balanceOf(user.id)).toBe(10); // first welcome landed

    // A second, distinct purchase (new transaction) — the welcome is one-time
    // via the ledger guard, not via webhook dedupe.
    await deliver(
      rcEvent('INITIAL_PURCHASE', user.id, {
        product_id: '00002',
        period_type: 'NORMAL',
      }),
    );

    const welcome = await prisma.creditLedger.findMany({
      where: { userId: user.id, type: 'GRANT', reason: 'welcome' },
    });
    expect(welcome).toHaveLength(1);
    expect(await balanceOf(user.id)).toBe(10);
  }, 45_000);

  it('14. RENEWAL → no credit change', async () => {
    const user = await seedUser('renewal', { credits: 6 });
    await deliver(
      rcEvent('RENEWAL', user.id, { product_id: 'monthlyafrica' }),
    );

    expect(await balanceOf(user.id)).toBe(6);
    const rows = await ledgerRows(user.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: 'GRANT', amount: 6, reason: 'seed' });
  }, 30_000);

  it('15. REFUND credits_10 with unspent balance ≥ 10 → balance −10, clawback row, no shortfall row', async () => {
    const user = await seedUser('refund-full', { credits: 12 });
    await deliver(rcEvent('REFUND', user.id, { product_id: 'credits_10' }));

    expect(await balanceOf(user.id)).toBe(2);
    const clawback = await prisma.creditLedger.findFirst({
      where: { userId: user.id, type: 'ADJUST', reason: 'clawback:rc-refund:credits_10' },
    });
    expect(clawback).toMatchObject({ amount: -10, balanceAfter: 2 });
    // No shortfall: the balance covered the clawback.
    expect(
      await prisma.creditLedger.findFirst({
        where: { userId: user.id, reason: { startsWith: 'shortfall:' } },
      }),
    ).toBeNull();
  }, 30_000);

  it('16. REFUND credits_10 after partial spend (grant 10, spend 7) → balance floors at 0, shortfall row shortfall:7:rc-refund:credits_10', async () => {
    const user = await seedUser('refund-short', { credits: 10 });
    await seedSpend(user.id, 7, `session:${randomSessionId()}`);
    expect(await balanceOf(user.id)).toBe(3);

    await deliver(rcEvent('REFUND', user.id, { product_id: 'credits_10' }));

    // Floors at 0 — the already-spent 7 become auditable debt, not a negative.
    expect(await balanceOf(user.id)).toBe(0);
    const rows = await ledgerRows(user.id);
    const clawback = rows.find(
      (r) => r.reason === 'clawback:rc-refund:credits_10',
    );
    expect(clawback).toMatchObject({ type: 'ADJUST', amount: -3, balanceAfter: 0 });
    const shortfall = rows.find(
      (r) => r.reason === 'shortfall:7:rc-refund:credits_10',
    );
    expect(shortfall).toMatchObject({ type: 'ADJUST', amount: 0, balanceAfter: 0 });
  }, 30_000);

  it('17. REFUND monthlyafrica (subscription product) → no clawback, no credit change', async () => {
    const user = await seedUser('refund-sub', { credits: 5 });
    await deliver(rcEvent('REFUND', user.id, { product_id: 'monthlyafrica' }));

    expect(await balanceOf(user.id)).toBe(5);
    const rows = await ledgerRows(user.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: 'GRANT', amount: 5, reason: 'seed' });
    expect(
      rows.find((r) => r.reason && r.reason.startsWith('clawback:')),
    ).toBeUndefined();
    expect(
      rows.find((r) => r.reason && r.reason.startsWith('shortfall:')),
    ).toBeUndefined();
  }, 30_000);
});

/** A random valid-shaped settle session id (used only as a spend reason). */
function randomSessionId() {
  return `e2e-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

// Stop the in-process mongod after everything (including cleanup) has run.
afterAll(async () => {
  // guard: if infra boot failed, mongod was never assigned
  if (mongod) await mongod.stop();
});
