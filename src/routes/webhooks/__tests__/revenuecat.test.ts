/**
 * Unit tests for the RevenueCat webhook routing fixes, covering the pure
 * helpers extracted to src/utils/webhookInvoiceUtils.ts:
 *
 *   - buildRevenueCatEventId: 60s time-bucketed dedupe keys for events with
 *     no transaction_id (PAYWALL_*). Previously the key was CONSTANT per
 *     (type, user) → exactly one stored event per user per type, ever
 *     (48 impressions = 48 users; funnel analytics truncated).
 *   - decideRevenueCatAdTracking: nullish price handling (a genuine $0 trial
 *     stays $0 instead of being fabricated into $9.99) and trial detection
 *     from period_type (no live product id contains "trial").
 *   - resolveRevenueCatPlanType: authoritative ISO-8601 duration mapping from
 *     the RC products API, validated against the LIVE product catalog
 *     (fetched read-only from GET /v2/projects/{id}/products).
 *
 * Only pure helpers are exercised — no prisma, no network, no notify paths.
 * TELEGRAM_BOT_TOKEN is blanked defensively in case the import graph grows.
 */
process.env.TELEGRAM_BOT_TOKEN = '';

import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  buildRevenueCatEventId,
  decideRevenueCatAdTracking,
  mapIsoDurationToPlanType,
  planTypeFromNameHeuristic,
  resolveRevenueCatPlanType,
  estimatePriceFromProductId,
  type RevenueCatProductMeta,
} from '@/utils/webhookInvoiceUtils';
import { decideAvatarCreditGrant, decideAvatarCreditClawback } from '../revenuecat';

// ─── buildRevenueCatEventId ──────────────────────────────────────────────────

describe('buildRevenueCatEventId', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keys purchase events on transaction_id + timestamps (legacy behavior)', () => {
    const event = {
      type: 'RENEWAL',
      app_user_id: 'user123',
      transaction_id: '2000001218508093',
      purchased_at_ms: 1786285138000,
      expiration_at_ms: 1786371538000,
    };
    expect(buildRevenueCatEventId(event)).toBe(
      'rc_RENEWAL_user123_2000001218508093_1786285138000',
    );
    // deterministic across calls
    expect(buildRevenueCatEventId(event)).toBe(buildRevenueCatEventId({ ...event }));
  });

  it('different transactions produce different ids', () => {
    const base = {
      type: 'INITIAL_PURCHASE',
      app_user_id: 'user123',
      purchased_at_ms: 1786285138000,
    };
    expect(buildRevenueCatEventId({ ...base, transaction_id: 'tx1' })).not.toBe(
      buildRevenueCatEventId({ ...base, transaction_id: 'tx2' }),
    );
  });

  it('no transaction_id: retries within the same 60s bucket dedupe to ONE key', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-23T10:00:20Z'));
    const first = buildRevenueCatEventId({
      type: 'PAYWALL_IMPRESSION',
      app_user_id: 'user123',
    });
    // RC retry 30s later — same minute bucket → same id → unique-constraint dedupe
    vi.setSystemTime(new Date('2026-09-23T10:00:50Z'));
    const retry = buildRevenueCatEventId({
      type: 'PAYWALL_IMPRESSION',
      app_user_id: 'user123',
    });
    expect(retry).toBe(first);
  });

  it('no transaction_id: distinct impressions a minute apart count separately', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-23T10:00:30Z'));
    const first = buildRevenueCatEventId({
      type: 'PAYWALL_IMPRESSION',
      app_user_id: 'user123',
    });
    vi.setSystemTime(new Date('2026-09-23T10:01:30Z'));
    const second = buildRevenueCatEventId({
      type: 'PAYWALL_IMPRESSION',
      app_user_id: 'user123',
    });
    expect(second).not.toBe(first);
  });

  it('no transaction_id: prefers the event own timestamp over arrival time', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-23T10:00:00Z'));
    const eventTime = '2026-09-23T09:07:00.000Z';
    const first = buildRevenueCatEventId({
      type: 'PAYWALL_CLOSE',
      app_user_id: 'user123',
      event_time: eventTime,
    });
    // A replay much later must derive the SAME key from event_time, not clock
    vi.setSystemTime(new Date('2026-09-23T18:45:00Z'));
    const replay = buildRevenueCatEventId({
      type: 'PAYWALL_CLOSE',
      app_user_id: 'user123',
      event_time: eventTime,
    });
    expect(replay).toBe(first);
    expect(first).toBe(`rc_PAYWALL_CLOSE_user123_notx_${Math.floor(Date.parse(eventTime) / 60_000)}`);
  });

  it('no transaction_id: event_timestamp_ms (RC v2 style) buckets too', () => {
    const ts = Date.parse('2026-09-23T09:07:00.000Z');
    expect(
      buildRevenueCatEventId({ type: 'PAYWALL_IMPRESSION', app_user_id: 'u1', event_timestamp_ms: ts }),
    ).toBe(`rc_PAYWALL_IMPRESSION_u1_notx_${Math.floor(ts / 60_000)}`);
  });

  it('no transaction_id: different users never collide', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-23T10:00:00Z'));
    expect(buildRevenueCatEventId({ type: 'PAYWALL_IMPRESSION', app_user_id: 'u1' })).not.toBe(
      buildRevenueCatEventId({ type: 'PAYWALL_IMPRESSION', app_user_id: 'u2' }),
    );
  });
});

// ─── decideRevenueCatAdTracking ──────────────────────────────────────────────

describe('decideRevenueCatAdTracking', () => {
  it('a genuine $0 trial STAYS $0 and routes to StartTrial, not CompletePayment', () => {
    // Regression: `price || estimate || 9.99` fabricated $9.99 CompletePayment
    // events on Meta/TikTok/X for every free trial.
    const d = decideRevenueCatAdTracking({
      eventType: 'INITIAL_PURCHASE',
      productId: '00002', // live WEEKLY product with a 3-day trial
      periodType: 'trial',
      price: 0,
      currency: 'USD',
    });
    expect(d.amount).toBe(0);
    expect(d.isTrial).toBe(true);
    expect(d.isTrialStart).toBe(true);
    expect(d.sendStartTrial).toBe(true);
    expect(d.sendCompletePayment).toBe(false);
  });

  it('accepts uppercase period_type (live payloads send "TRIAL")', () => {
    const d = decideRevenueCatAdTracking({
      eventType: 'INITIAL_PURCHASE',
      productId: '00002',
      periodType: 'TRIAL',
      price: 0,
    });
    expect(d.isTrial).toBe(true);
    expect(d.sendStartTrial).toBe(true);
  });

  it('a $0 non-trial event (e.g. SANDBOX renewal) sends nothing', () => {
    const d = decideRevenueCatAdTracking({
      eventType: 'RENEWAL',
      productId: '00002',
      periodType: 'NORMAL',
      price: 0,
    });
    expect(d.amount).toBe(0);
    expect(d.sendStartTrial).toBe(false);
    expect(d.sendCompletePayment).toBe(false);
  });

  it('TRIAL_CONVERSION with a real price fires CompletePayment at that price', () => {
    const d = decideRevenueCatAdTracking({
      eventType: 'TRIAL_CONVERSION',
      productId: '00002',
      periodType: 'normal',
      price: 4.99,
      currency: 'usd',
    });
    expect(d.amount).toBe(4.99);
    expect(d.isTrial).toBe(false);
    expect(d.sendCompletePayment).toBe(true);
    expect(d.sendStartTrial).toBe(false);
    expect(d.currency).toBe('USD'); // normalized
  });

  it('missing price + non-trial keeps the legacy estimate fallback', () => {
    const d = decideRevenueCatAdTracking({
      eventType: 'RENEWAL',
      productId: 'weekly_plan',
      periodType: 'normal',
      price: null,
      currency: null,
    });
    expect(d.amount).toBe(4.99); // estimatePriceFromProductId('weekly_plan')
    expect(d.currency).toBe('USD'); // default
    expect(d.sendCompletePayment).toBe(true);
  });

  it('missing price + trial is treated as $0 (never estimates a paid price for a trial)', () => {
    const d = decideRevenueCatAdTracking({
      eventType: 'INITIAL_PURCHASE',
      productId: 'monthlyafrica',
      periodType: 'trial',
      price: undefined,
    });
    expect(d.amount).toBe(0);
    expect(d.sendStartTrial).toBe(true);
  });

  it('a trial renewal still in its trial period stays on StartTrial', () => {
    const d = decideRevenueCatAdTracking({
      eventType: 'RENEWAL',
      productId: '00002',
      periodType: 'trial',
      price: 0,
    });
    expect(d.isTrialStart).toBe(false); // only INITIAL_PURCHASE is a trial START
    expect(d.sendStartTrial).toBe(true);
    expect(d.sendCompletePayment).toBe(false);
  });
});

// ─── resolveRevenueCatPlanType (validated against the LIVE RC catalog) ───────

/**
 * Live mapping captured read-only from
 * GET https://api.revenuecat.com/v2/projects/{REVENUECAT_PROJECT_ID}/products
 * (store_identifier | subscription.duration | display_name).
 * Keyword-only detection mis-filed most of these as charged_monthly.
 */
const LIVE_CATALOG: Array<[string, string | null, string | null, string]> = [
  // store_identifier      duration  display_name            expected plan
  ['yearly_plan', 'P1Y', 'Yearly Plan', 'charged_yearly'],
  ['yearlyafrica', null, 'Yearly Plan Africa', 'charged_yearly'], // was: monthly (no id keyword)
  ['00002', 'P1W', 'Weekly Plan', 'charged_weekly'], // was: monthly — live phoenixadev bug
  ['learnrithmai_.:africaweekly', 'P1W', null, 'charged_weekly'],
  ['000003', 'P1Y', 'Yearly Plan', 'charged_yearly'], // was: monthly ($34.99/yr product)
  ['learnrithmai_.:yearly', 'P1Y', 'Yearly Plan', 'charged_yearly'],
  ['learnrithmai_.:africanyearly', 'P1Y', null, 'charged_yearly'],
  ['00001', null, 'Monthly Plan', 'charged_monthly'],
  ['monthlyafrica', 'P1M', 'Monthly Plan Africa', 'charged_monthly'],
  ['monthly_plan', 'P1M', 'Monthly Plan', 'charged_monthly'],
  ['weekly_plan', 'P1W', 'Weekly Plan', 'charged_weekly'],
  ['learnrithmai_.:monthlyplan', 'P1M', 'Monthly Plan', 'charged_monthly'],
  ['africa', null, 'Weekly Plan Africa', 'charged_weekly'], // was: monthly
  ['learnrithmai_.:africanmonthly', 'P1M', null, 'charged_monthly'],
  ['learnrithmai_.:learnrithm2026', 'P1W', 'Weekly Plan', 'charged_weekly'], // was: monthly
];

describe('resolveRevenueCatPlanType (live catalog)', () => {
  it.each(LIVE_CATALOG)(
    '%s (duration=%s, name=%s) → %s',
    (storeIdentifier, duration, displayName, expected) => {
      const meta: RevenueCatProductMeta = { duration, displayName };
      expect(resolveRevenueCatPlanType(storeIdentifier, meta)).toBe(expected);
    },
  );
});

describe('resolveRevenueCatPlanType (fallbacks)', () => {
  it('unknown product / API unavailable falls back to the product-id keyword heuristic', () => {
    // '00002' has no period keyword → legacy default monthly (documents why the
    // API cache matters); 'learnrithmai_.:yearly' still resolves via keyword.
    expect(resolveRevenueCatPlanType('00002', undefined)).toBe('charged_monthly');
    expect(resolveRevenueCatPlanType('learnrithmai_.:yearly', undefined)).toBe('charged_yearly');
    expect(resolveRevenueCatPlanType('monthlyafrica', undefined)).toBe('charged_monthly');
  });

  it('promo / lifetime products keep the legacy default', () => {
    expect(resolveRevenueCatPlanType('rc_promo_pro_custom', { duration: null, displayName: null })).toBe(
      'charged_monthly',
    );
    expect(resolveRevenueCatPlanType('anything', { duration: 'P1Y', displayName: 'Lifetime' })).toBe(
      'charged_monthly',
    );
  });

  it('no product at all defaults to monthly', () => {
    expect(resolveRevenueCatPlanType(undefined, undefined)).toBe('charged_monthly');
    expect(resolveRevenueCatPlanType(null, null)).toBe('charged_monthly');
  });
});

describe('mapIsoDurationToPlanType', () => {
  it.each([
    ['P1W', 'charged_weekly'],
    ['P1M', 'charged_monthly'],
    ['P1Y', 'charged_yearly'],
    ['P3D', 'charged_weekly'], // day-granularity → weekly bucket
    ['P6M', 'charged_monthly'],
    ['p1y', 'charged_yearly'], // case-insensitive
  ])('%s → %s', (duration, expected) => {
    expect(mapIsoDurationToPlanType(duration)).toBe(expected);
  });

  it.each([[null], [undefined], [''], ['garbage'], ['P'], ['PT30M']])(
    '%p → null',
    (duration) => {
      expect(mapIsoDurationToPlanType(duration as string | null)).toBeNull();
    },
  );
});

describe('planTypeFromNameHeuristic', () => {
  it('year beats week beats month, null when nothing matches', () => {
    expect(planTypeFromNameHeuristic('Yearly Plan Africa')).toBe('charged_yearly');
    expect(planTypeFromNameHeuristic('Weekly Plan')).toBe('charged_weekly');
    expect(planTypeFromNameHeuristic('Monthly Plan')).toBe('charged_monthly');
    expect(planTypeFromNameHeuristic('00002')).toBeNull();
    expect(planTypeFromNameHeuristic(null, undefined)).toBeNull();
  });
});

describe('estimatePriceFromProductId (legacy fallback, moved verbatim)', () => {
  it('keyword prices and default', () => {
    expect(estimatePriceFromProductId('weekly_plan')).toBe(4.99);
    expect(estimatePriceFromProductId('monthlyafrica')).toBe(9.99);
    expect(estimatePriceFromProductId('learnrithmai_.:yearly')).toBe(79.99);
    expect(estimatePriceFromProductId('00002')).toBe(9.99); // default
    expect(estimatePriceFromProductId(undefined)).toBeUndefined();
  });
});

// ─── decideAvatarCreditGrant / decideAvatarCreditClawback (Unit E) ───────────
//
// Pure credit-policy decisions exported from the route module (same
// pure-helper pattern as webhookInvoiceUtils — no prisma, no notify paths):
//   - NON_RENEWING_PURCHASE of a credits_<n> store product → pack grant,
//   - first non-trial INITIAL_PURCHASE (a real subscription payment) →
//     one-time welcome grant (idempotence via hasLedgerEntry in the handler),
//   - REFUND of a credits_<n> product → claw back that many credits
//     (subscription refunds claw back nothing).

describe('decideAvatarCreditGrant', () => {
  it('maps a credit-pack consumable to a pack grant', () => {
    expect(decideAvatarCreditGrant('NON_RENEWING_PURCHASE', 'credits_10', false))
      .toEqual({ kind: 'pack', amount: 10 });
  });
  it('maps a first non-trial INITIAL_PURCHASE to a welcome grant', () => {
    expect(decideAvatarCreditGrant('INITIAL_PURCHASE', 'monthlyafrica', false))
      .toEqual({ kind: 'welcome', amount: 10 });
  });
  it('ignores trial starts and renewals', () => {
    expect(decideAvatarCreditGrant('INITIAL_PURCHASE', 'monthlyafrica', true)).toBeNull();
    expect(decideAvatarCreditGrant('RENEWAL', 'credits_10', false)).toBeNull();
  });
  it('ignores non-credit consumables', () => {
    expect(decideAvatarCreditGrant('NON_RENEWING_PURCHASE', 'some_other_pack', false)).toBeNull();
  });
});

describe('decideAvatarCreditClawback', () => {
  it('maps a refunded credit pack to its clawback amount', () => {
    expect(decideAvatarCreditClawback('REFUND', 'credits_10')).toBe(10);
  });
  it('ignores subscription refunds and non-credit products', () => {
    expect(decideAvatarCreditClawback('REFUND', 'monthlyafrica')).toBeNull();
    expect(decideAvatarCreditClawback('REFUND', null)).toBeNull();
  });
  // The live App Store product is `Credits_10` (capital C — ASC ids are
  // immutable); matching is case-insensitive so it behaves exactly like
  // credits_10 for grants AND clawbacks.
  it('matches credit pack ids case-insensitively (App Store Credits_10)', () => {
    expect(decideAvatarCreditGrant('NON_RENEWING_PURCHASE', 'Credits_10', false))
      .toEqual({ kind: 'pack', amount: 10 });
    expect(decideAvatarCreditClawback('REFUND', 'Credits_10')).toBe(10);
  });
});
