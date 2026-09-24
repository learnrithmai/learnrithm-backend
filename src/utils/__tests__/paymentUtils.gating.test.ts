/**
 * Unit tests for the subscription-entitlement GATING in paymentUtils.
 *
 * These lock in the fixes from the 2026-09 entitlement audit:
 *
 *   BUG 1 (CRITICAL) — the legacy `user.plan !== 'free' → Pro` fallback granted
 *   Pro with no expiry and no provider. 56 users (85% of all "Pro" reads) had
 *   zero payment evidence and rode only that fallback (isPro null/false, no
 *   subscriptionExpiresAt, no Subscription row). Pro now requires an RC
 *   entitlement (isPro === true + null-or-future expiry) or an active web
 *   Subscription row. NEVER a bare plan value.
 *
 *   DECISION — user-level isPro=true + NULL subscriptionExpiresAt stays Pro:
 *   RC webhook grants always set the expiry, so null-expiry + isPro=true is an
 *   intentional manual/lifetime/promo grant (e.g. nelonwubude@gmail.com,
 *   rc_promo_pro_lifetime).
 *
 *   BUG B — a Subscription row with a MISSING/unparseable subscriptionRenewsAt
 *   read as active-forever. It now reads as cannot-verify → NOT pro.
 *
 *   Spelling — Paystack wrote 'cancelled' (double-L), Polar 'canceled'.
 *   normalizeSubscriptionStatus canonicalizes to 'canceled' and the web branch
 *   gates on the normalized value, so a cancelled sub never grants.
 *
 *   Join — Paystack subscription.create rows historically wrote
 *   `userId: customer.email`; the web branch now joins on userId OR email
 *   (still requiring active status + verifiable future renewsAt).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Subscription } from '@prisma/client';

// Prisma is mocked so no real client (and no DB connection side effects) is
// ever constructed — same pattern as routes/__tests__/masteryDebug.test.ts.
vi.mock('@/config/db/prisma', () => ({
  default: {
    subscription: { findMany: vi.fn().mockResolvedValue([]) },
    user: { update: vi.fn().mockResolvedValue({}) },
  },
}));

// Silence the heavy debug logging the gating path emits.
vi.mock('@/utils/chalkLogger', () => ({
  default: {
    info: vi.fn(),
    warning: vi.fn(),
    warn: vi.fn(),
    success: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    database: vi.fn(),
    server: vi.fn(),
    auth: vi.fn(),
    startup: vi.fn(),
    service: vi.fn(),
    system: vi.fn(),
    webhook: vi.fn(),
  },
}));

import prisma from '@/config/db/prisma';
import {
  getUnifiedSubscriptionStatus,
  isUserPro,
  normalizeSubscriptionStatus,
  normalizePlanValue,
  type SafeUser,
} from '../paymentUtils';

// ─── fixtures ────────────────────────────────────────────────────────────────

const NOW = Date.now();
const futureIso = new Date(NOW + 30 * 24 * 3600 * 1000).toISOString();
const pastIso = new Date(NOW - 30 * 24 * 3600 * 1000).toISOString();
/** Legacy `Date.toString()`-format string — 25 such rows exist in production. */
const futureLegacyJsString = new Date(NOW + 14 * 24 * 3600 * 1000).toString();
const pastLegacyJsString = new Date(NOW - 14 * 24 * 3600 * 1000).toString();

const makeUser = (overrides: Partial<SafeUser> = {}): SafeUser => ({
  id: '6a7925586fbfd193faedbf9b',
  email: 'audited-user@example.com',
  isPro: null,
  plan: 'free',
  revenuecatEntitlements: [],
  revenuecatUserId: null,
  subscriptionStatus: null,
  subscriptionPlan: null,
  subscriptionExpiresAt: null,
  subscriptionPurchasedAt: null,
  ...overrides,
});

const makeSub = (overrides: Partial<Subscription> = {}): Subscription => ({
  id: 'sub-0001',
  cardBrand: null,
  cardLastFour: null,
  email: 'audited-user@example.com',
  product: 'Monthly Plan Global',
  status: 'active',
  subscriptionCreatedAt: '2026-08-01T00:00:00.000Z',
  subscriptionRenewsAt: futureIso,
  subscriptionStartAt: '2026-08-01T00:00:00.000Z',
  trialEndsAt: null,
  userId: '6a7925586fbfd193faedbf9b',
  ...overrides,
});

// ─── normalizeSubscriptionStatus ─────────────────────────────────────────────

describe('normalizeSubscriptionStatus', () => {
  it("canonicalizes Paystack's double-L 'cancelled' to Polar's 'canceled'", () => {
    expect(normalizeSubscriptionStatus('cancelled')).toBe('canceled');
    expect(normalizeSubscriptionStatus('CANCELLED')).toBe('canceled');
    expect(normalizeSubscriptionStatus('Cancelled ')).toBe('canceled');
  });

  it("leaves Polar's single-L 'canceled' (and everything else) untouched modulo case/trim", () => {
    expect(normalizeSubscriptionStatus('canceled')).toBe('canceled');
    expect(normalizeSubscriptionStatus('active')).toBe('active');
    expect(normalizeSubscriptionStatus(' TRIALING ')).toBe('trialing');
  });

  it('handles absent values', () => {
    expect(normalizeSubscriptionStatus(null)).toBe('');
    expect(normalizeSubscriptionStatus(undefined)).toBe('');
    expect(normalizeSubscriptionStatus('')).toBe('');
  });
});

describe('normalizePlanValue', () => {
  it('trims, lowercases, and defaults to free', () => {
    expect(normalizePlanValue('  Pro ')).toBe('pro');
    expect(normalizePlanValue('RC_PROMO_PRO_LIFETIME')).toBe('rc_promo_pro_lifetime');
    expect(normalizePlanValue(null)).toBe('free');
    expect(normalizePlanValue(undefined)).toBe('free');
    expect(normalizePlanValue('')).toBe('free');
  });
});

// ─── BUG 1: the legacy plan-only fallback is dead ────────────────────────────

describe('legacy plan-only fallback (BUG 1)', () => {
  it('a non-free plan with NO other evidence is FREE (the 56 free-riders)', async () => {
    // Shape of the audit's free-riders: plan != 'free', isPro null/false,
    // no subscriptionExpiresAt, no Subscription rows.
    for (const isProValue of [null, false]) {
      const status = await getUnifiedSubscriptionStatus(
        makeUser({ plan: 'pro', isPro: isProValue }),
        [],
      );
      expect(status.isPro).toBe(false);
      expect(status.source).toBe('none');
      expect(status.status).toBe('free');
    }
  });

  it('fancy plan names do not grant either — no marker rescues a plan-only user', async () => {
    const status = await getUnifiedSubscriptionStatus(
      makeUser({ plan: 'rc_promo_pro_lifetime', isPro: null }),
      [],
    );
    expect(status.isPro).toBe(false);
  });

  it('an expired RC entitlement is NOT resurrected by a stale plan column', async () => {
    const status = await getUnifiedSubscriptionStatus(
      makeUser({ plan: 'pro', isPro: true, subscriptionExpiresAt: new Date(pastIso) }),
      [],
    );
    expect(status.isPro).toBe(false);
    expect(status.source).toBe('none');
    // The reason should say the RC entitlement expired (debuggability).
    expect(String(status.details.reason)).toMatch(/expired/i);
  });
});

// ─── RC branch (user-level entitlement) ──────────────────────────────────────

describe('RevenueCat branch (isPro + subscriptionExpiresAt)', () => {
  it('isPro=true + null expiry → PRO (manual/lifetime/promo grants are intentional)', async () => {
    // nelonwubude@gmail.com shape: rc_promo_pro_lifetime, expiresAt null.
    const status = await getUnifiedSubscriptionStatus(
      makeUser({
        isPro: true,
        plan: 'rc_promo_pro_lifetime',
        subscriptionPlan: 'rc_promo_pro_lifetime',
        subscriptionExpiresAt: null,
        revenuecatUserId: '$RCAnonymousID:xyz',
      }),
      [],
    );
    expect(status.isPro).toBe(true);
    expect(status.source).toBe('revenuecat');
    expect(status.expiresAt).toBeNull();
  });

  it('isPro=true + future expiry → PRO', async () => {
    const status = await getUnifiedSubscriptionStatus(
      makeUser({ isPro: true, subscriptionExpiresAt: new Date(futureIso) }),
      [],
    );
    expect(status.isPro).toBe(true);
    expect(status.source).toBe('revenuecat');
    expect(status.expiresAt).toEqual(new Date(futureIso));
  });

  it('isPro=true + PAST expiry → FREE (falls through, nothing re-grants)', async () => {
    const status = await getUnifiedSubscriptionStatus(
      makeUser({
        isPro: true,
        plan: 'pro',
        subscriptionExpiresAt: new Date(pastIso),
      }),
      [],
    );
    expect(status.isPro).toBe(false);
  });

  it('isPro=false/null is never Pro regardless of expiry or plan', async () => {
    for (const isProValue of [false, null]) {
      const status = await getUnifiedSubscriptionStatus(
        makeUser({
          isPro: isProValue,
          plan: 'pro',
          subscriptionExpiresAt: new Date(futureIso),
        }),
        [],
      );
      expect(status.isPro).toBe(false);
    }
  });
});

// ─── BUG B: web Subscription rows must verify a renewal date ─────────────────

describe('web branch renewal-date verification (BUG B)', () => {
  it('active status + future renewsAt → PRO', async () => {
    const status = await getUnifiedSubscriptionStatus(makeUser(), [makeSub()]);
    expect(status.isPro).toBe(true);
    expect(status.source).toBe('polar');
  });

  it('MISSING renewsAt → FREE (cannot verify, never active-forever)', async () => {
    const status = await getUnifiedSubscriptionStatus(
      makeUser(),
      [makeSub({ subscriptionRenewsAt: null })],
    );
    expect(status.isPro).toBe(false);
  });

  it('unparseable renewsAt → FREE (NaN guard)', async () => {
    const status = await getUnifiedSubscriptionStatus(
      makeUser(),
      [makeSub({ subscriptionRenewsAt: 'not-a-date' })],
    );
    expect(status.isPro).toBe(false);
  });

  it('PAST renewsAt → FREE', async () => {
    const status = await getUnifiedSubscriptionStatus(
      makeUser(),
      [makeSub({ subscriptionRenewsAt: pastIso })],
    );
    expect(status.isPro).toBe(false);
  });

  it('parses legacy Date.toString()-format renewsAt strings (25 prod rows)', async () => {
    const future = await getUnifiedSubscriptionStatus(
      makeUser(),
      [makeSub({ subscriptionRenewsAt: futureLegacyJsString })],
    );
    expect(future.isPro).toBe(true);

    const past = await getUnifiedSubscriptionStatus(
      makeUser(),
      [makeSub({ subscriptionRenewsAt: pastLegacyJsString })],
    );
    expect(past.isPro).toBe(false);
  });

  it('expired RC + active web sub still grants via the web branch', async () => {
    const status = await getUnifiedSubscriptionStatus(
      makeUser({ isPro: true, subscriptionExpiresAt: new Date(pastIso) }),
      [makeSub()],
    );
    expect(status.isPro).toBe(true);
    expect(status.source).toBe('polar');
  });
});

// ─── status normalization at the gate ────────────────────────────────────────

describe('cancelled/canceled normalization in the web branch', () => {
  it("Paystack 'cancelled' with a FUTURE renewsAt does NOT grant", async () => {
    const status = await getUnifiedSubscriptionStatus(
      makeUser(),
      [makeSub({ status: 'cancelled', subscriptionRenewsAt: futureIso })],
    );
    expect(status.isPro).toBe(false);
  });

  it("Polar 'canceled' with a FUTURE renewsAt does NOT grant", async () => {
    const status = await getUnifiedSubscriptionStatus(
      makeUser(),
      [makeSub({ status: 'canceled', subscriptionRenewsAt: futureIso })],
    );
    expect(status.isPro).toBe(false);
  });

  it("'trialing' with a future renewsAt grants", async () => {
    const status = await getUnifiedSubscriptionStatus(
      makeUser(),
      [makeSub({ status: 'trialing' })],
    );
    expect(status.isPro).toBe(true);
  });

  it('missing/null status never grants', async () => {
    const status = await getUnifiedSubscriptionStatus(
      makeUser(),
      [makeSub({ status: null })],
    );
    expect(status.isPro).toBe(false);
  });
});

// ─── BUG 4: userId OR email join ─────────────────────────────────────────────

describe('web branch join (BUG 4: Paystack rows with userId = customer.email)', () => {
  it('grants when ONLY the email matches (legacy Paystack subscription.create rows)', async () => {
    const status = await getUnifiedSubscriptionStatus(
      makeUser(),
      [makeSub({ userId: 'audited-user@example.com' })], // userId is the email!
    );
    expect(status.isPro).toBe(true);
  });

  it('grants when ONLY the userId matches (email differs/absent on the row)', async () => {
    const status = await getUnifiedSubscriptionStatus(
      makeUser(),
      [makeSub({ email: 'someone-else@example.com' })],
    );
    expect(status.isPro).toBe(true);
  });

  it('still REJECTS rows joined on neither id nor email', async () => {
    const status = await getUnifiedSubscriptionStatus(
      makeUser(),
      [makeSub({ userId: 'different-user-id', email: 'different@example.com' })],
    );
    expect(status.isPro).toBe(false);
  });

  it('the relaxed join cannot rescue a cancelled/invisible-status row', async () => {
    const status = await getUnifiedSubscriptionStatus(
      makeUser(),
      [makeSub({ userId: 'audited-user@example.com', status: 'cancelled' })],
    );
    expect(status.isPro).toBe(false);
  });
});

// ─── self-sufficient fetch path ──────────────────────────────────────────────

describe('self-sufficient prisma fetch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (prisma.subscription.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([makeSub()]);
  });

  it('queries by userId OR email with active statuses only', async () => {
    const status = await getUnifiedSubscriptionStatus(makeUser());
    expect(status.isPro).toBe(true);
    expect(prisma.subscription.findMany).toHaveBeenCalledWith({
      where: {
        OR: [
          { userId: '6a7925586fbfd193faedbf9b' },
          { email: 'audited-user@example.com' },
        ],
        status: { in: ['active', 'trialing'] },
      },
    });
  });

  it('DB fetch failure degrades to free (never throws)', async () => {
    (prisma.subscription.findMany as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error('P1001 connection reset'),
    );
    const status = await getUnifiedSubscriptionStatus(makeUser({ plan: 'pro' }));
    expect(status.isPro).toBe(false);
    expect(status.status).toBe('free');
  });
});

// ─── isUserPro passthrough ───────────────────────────────────────────────────

describe('isUserPro', () => {
  it('free-rider shape → false; earned shapes → true', async () => {
    expect(await isUserPro(makeUser({ plan: 'pro', isPro: null }), [])).toBe(false);
    expect(await isUserPro(makeUser({ isPro: true, subscriptionExpiresAt: null }), [])).toBe(true);
    expect(await isUserPro(makeUser(), [makeSub()])).toBe(true);
    expect(await isUserPro(makeUser(), [makeSub({ subscriptionRenewsAt: null })])).toBe(false);
  });
});
