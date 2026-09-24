/**
 * Unit tests for the webhook → SubscriptionInvoice builders shared by the
 * RevenueCat / Polar / Paystack webhook handlers.
 *
 * Every mock payload below is modeled on a REAL payload:
 *   - RevenueCat events are lifted verbatim from `WebhookEvent.rawPayload`
 *     rows captured in production (INITIAL_PURCHASE / RENEWAL /
 *     NON_RENEWING_PURCHASE / PRODUCT_CHANGE).
 *   - Polar order shapes mirror `GET https://api.polar.sh/v1/orders`
 *     (total_amount in cents, lowercase currency, billing_reason
 *     "purchase" | "subscription_cycle", embedded product/customer).
 *   - Paystack charge shapes mirror `GET /transaction/:id` for successful
 *     recurring subscription charges (amount in kobo, plan object with
 *     plan_code/interval, metadata.invoice_action — NO planType).
 *
 * Load-bearing invariants (dashboard reads depend on them):
 *   - amounts in MAJOR units (cents/kobo ÷ 100) and never guessed
 *   - currency UPPERCASE
 *   - dates ISO-8601 UTC strings (never JS-Date toString() output)
 *   - deterministic invoice ids → retries dedupe
 *   - 'paid' status only for money-moving events
 */
import { describe, it, expect } from 'vitest';
import {
  toIsoDate,
  normalizeCurrencyCode,
  minorUnitsToMajor,
  addBillingInterval,
  mapRevenueCatProductToName,
  mapPaystackPlanToName,
  mapPolarBillingReason,
  mapRevenueCatBillingReason,
  buildRevenueCatInvoice,
  buildPolarOrderInvoice,
  buildPaystackChargeInvoice,
  isPaystackSubscriptionPayment,
} from '../webhookInvoiceUtils';

// ─── shared fixtures ─────────────────────────────────────────────────────────

const RC_USER = { id: '6a7925586fbfd193faedbf9b', email: 'nelonwabude@gmail.com' };

/** Real production RENEWAL payload (SANDBOX, price 0) — trimmed to relevant fields. */
const RC_RENEWAL_EVENT = {
  type: 'RENEWAL',
  id: '98A15A66-108D-43E6-AB0A-ED46CB7E09F9',
  event_timestamp_ms: 1786285242507,
  product_id: '00002',
  period_type: 'NORMAL',
  purchased_at_ms: 1786285138000,
  expiration_at_ms: 1786371538000,
  environment: 'SANDBOX',
  entitlement_ids: ['pro'],
  presented_offering_id: 'monthly plan',
  transaction_id: '2000001218508093',
  original_transaction_id: '2000001205552996',
  country_code: 'NG',
  app_user_id: '$RCAnonymousID:51d96ec7df7042368e0e72b22d826ac9',
  currency: 'NGN',
  price: 0,
  price_in_purchased_currency: 0,
  store: 'APP_STORE',
  renewal_number: 13,
};

/** Real production INITIAL_PURCHASE (trial → price 0). */
const RC_TRIAL_INITIAL_EVENT = {
  ...RC_RENEWAL_EVENT,
  type: 'INITIAL_PURCHASE',
  id: 'DC0FF95A-283E-4C63-BD00-E37374BD012D',
  period_type: 'TRIAL',
  product_id: 'learnrithmai_.:learnrithm2026',
  presented_offering_id: 'monthly plan',
  transaction_id: 'GPA.3360-3423-2242-21303',
  original_transaction_id: 'GPA.3360-3423-2242-21303',
  purchased_at_ms: 1786325441442,
  expiration_at_ms: 1786584578085,
  app_user_id: '6a7925586fbfd193faedbf9b',
  subscriber_attributes: {
    $email: { value: 'nelonwabude@gmail.com', updated_at_ms: 1786324314856 },
  },
};

/** A paid Play Store monthly purchase in NGN. */
const RC_PAID_INITIAL_EVENT = {
  ...RC_TRIAL_INITIAL_EVENT,
  type: 'INITIAL_PURCHASE',
  period_type: 'NORMAL',
  currency: 'NGN',
  price_in_purchased_currency: 1500,
  price: 1500,
};

/** Real Polar one-time order (GET /v1/orders, id 2933ae42…, $27.00). */
const POLAR_ONE_TIME_ORDER = {
  id: '2933ae42-3f52-4a7d-9654-fca438b38646',
  status: 'paid',
  amount: 2250,
  total_amount: 2700,
  net_amount: 2250,
  currency: 'usd',
  billing_reason: 'purchase',
  invoice_number: 'LEARNRITHMAI-0027',
  product_id: '96407c30-32bb-4e4b-a9fd-ddaf4d98820b',
  product: {
    id: '96407c30-32bb-4e4b-a9fd-ddaf4d98820b',
    name: 'INVOICE',
    recurring_interval: null,
    is_recurring: false,
  },
  subscription_id: null,
  customer_id: 'e63a2b55-5bc4-4a67-9958-1228ade1a2fb',
  created_at: '2026-09-17T14:54:35.206909Z',
  customer: {
    id: 'e63a2b55-5bc4-4a67-9958-1228ade1a2fb',
    email: 'kplimok367@gmail.com',
  },
};

/** Polar subscription order — $9.99 monthly, first cycle. */
const POLAR_SUB_FIRST_ORDER = {
  id: 'ed23b9bc-1111-2222-3333-444455556666',
  status: 'paid',
  total_amount: 999,
  currency: 'usd',
  billing_reason: 'subscription_create',
  invoice_number: 'LEARNRITHMAI-0009',
  product: {
    id: '70ff2fd8-395f-4fb5-a7bd-2e2d3ec26571',
    name: 'Monthly Plan Global',
    recurring_interval: 'month',
  },
  subscription_id: '42a83fb6-a897-4157-bfcf-b3f0e424ca8c',
  created_at: '2025-12-03T06:00:24.622Z',
  customer: { id: 'c1', email: 'devinmakoto@gmail.com' },
};

/** Polar subscription renewal cycle. */
const POLAR_SUB_RENEWAL_ORDER = {
  ...POLAR_SUB_FIRST_ORDER,
  id: '41060f2d-e343-4f09-bb70-a13e7502596f',
  total_amount: 0,
  billing_reason: 'subscription_cycle',
  invoice_number: 'LEARNRITHMAI-0022',
  product: {
    id: '70ff2fd8-395f-4fb5-a7bd-2e2d3ec26571',
    name: 'Monthly Plan Global',
    recurring_interval: 'month',
  },
  subscription_id: '29ee11ff-ecc4-45a4-8c9f-5c446747a1a6',
  created_at: '2026-08-28T21:43:04.415975Z',
  customer: { id: 'c2', email: 'testaccount@learnrithm.com' },
};

/** Real successful Paystack recurring card charge (GET /transaction/6545412158). */
const PAYSTACK_RECURRING_CHARGE = {
  id: 6545412158,
  status: 'success',
  amount: 10153,
  currency: 'NGN',
  channel: 'card',
  paid_at: '2026-09-10T17:45:46.000Z',
  created_at: '2026-09-10T17:45:40.000Z',
  metadata: { invoice_action: 'update' },
  customer: { email: 'peter@learnrithm.com' },
  authorization: { card_type: 'verve debit ', last4: '5186' },
  plan: {
    id: 1953338,
    name: 'Monthly Plan',
    plan_code: 'PLN_eyvleu5pikwqa55',
    description: 'Learnrithm Ai Monthly Plan',
    amount: 250000,
    interval: 'monthly',
    currency: 'NGN',
  },
};

/** Checkout-initiated Paystack subscription payment (legacy metadata shape). */
const PAYSTACK_CHECKOUT_CHARGE = {
  ...PAYSTACK_RECURRING_CHARGE,
  id: 5421034515,
  amount: 101523,
  channel: 'card',
  paid_at: '2025-10-11T23:57:04.000Z',
  metadata: {
    userId: '68b2ee6025b4cfea881ec1a3',
    planType: 'monthly',
    provider: 'paystack',
  },
  customer: { email: 'darasimioyetola42@gmail.com' },
  plan: {
    id: 1953340,
    name: 'test plan',
    plan_code: 'PLN_j4x661p8objdmpy',
    amount: 100000,
    interval: 'weekly',
    currency: 'NGN',
  },
};

/** One-off Telegram VIP deposit — must NOT produce a subscription invoice. */
const PAYSTACK_ONE_OFF = {
  id: 6583166254,
  status: 'abandoned',
  amount: 517767,
  currency: 'NGN',
  channel: 'bank_transfer',
  metadata: { product: 'telegram_bot_subscription', plan_type: 'basic', telegram_id: '7847200596' },
  customer: { email: 'gbogwavictory@gmail.com' },
};

// ─── primitive normalizers ───────────────────────────────────────────────────

describe('toIsoDate', () => {
  it('normalizes epoch ms', () => {
    expect(toIsoDate(1786325441442)).toBe('2026-08-10T01:30:41.442Z');
  });

  it('normalizes epoch seconds', () => {
    expect(toIsoDate(1786325441)).toBe('2026-08-10T01:30:41.000Z');
  });

  it('passes ISO strings through normalized', () => {
    expect(toIsoDate('2026-09-17T14:54:35.206909Z')).toBe('2026-09-17T14:54:35.206Z'); // ms truncation
  });

  it('normalizes legacy JS-Date strings to real ISO (never re-emits them)', () => {
    const iso = toIsoDate('Sun Apr 06 2025 22:27:35 GMT+0000 (Coordinated Universal Time)');
    expect(iso).toBe('2025-04-06T22:27:35.000Z');
    expect(iso).not.toMatch(/GMT|\(/);
  });

  it('returns null for garbage and applies the fallback', () => {
    expect(toIsoDate('not-a-date')).toBeNull();
    expect(toIsoDate(undefined, new Date('2026-01-01T00:00:00Z'))).toBe('2026-01-01T00:00:00.000Z');
  });
});

describe('normalizeCurrencyCode', () => {
  it('uppercases provider currencies', () => {
    expect(normalizeCurrencyCode('usd')).toBe('USD');
    expect(normalizeCurrencyCode('NGN')).toBe('NGN');
    expect(normalizeCurrencyCode('Gbp')).toBe('GBP');
  });

  it('falls back on invalid input', () => {
    expect(normalizeCurrencyCode(null)).toBe('USD');
    expect(normalizeCurrencyCode('N')).toBe('USD');
    expect(normalizeCurrencyCode(undefined, 'NGN')).toBe('NGN');
  });
});

describe('minorUnitsToMajor (cents / kobo)', () => {
  it('converts Polar cents to dollars', () => {
    expect(minorUnitsToMajor(999)).toBe(9.99);
    expect(minorUnitsToMajor(2700)).toBe(27);
  });

  it('converts Paystack kobo to naira', () => {
    expect(minorUnitsToMajor(10153)).toBe(101.53);
    expect(minorUnitsToMajor(517767)).toBe(5177.67);
  });

  it('never fabricates amounts', () => {
    expect(minorUnitsToMajor(undefined)).toBe(0);
    expect(minorUnitsToMajor('abc')).toBe(0);
    expect(minorUnitsToMajor(-5)).toBe(0);
  });
});

describe('addBillingInterval', () => {
  it('adds a month by default', () => {
    expect(addBillingInterval('2026-01-31T10:56:00.000Z', 'monthly').toISOString())
      .toBe('2026-02-28T10:56:00.000Z');
  });
  it('adds weeks and years', () => {
    expect(addBillingInterval('2026-09-10T00:00:00.000Z', 'weekly').toISOString())
      .toBe('2026-09-17T00:00:00.000Z');
    expect(addBillingInterval('2025-09-29T16:08:17.000Z', 'yearly').toISOString())
      .toBe('2026-09-29T16:08:17.000Z');
  });
});

// ─── product naming ──────────────────────────────────────────────────────────

describe('mapRevenueCatProductToName', () => {
  it('maps offering + country to dashboard plan naming', () => {
    expect(mapRevenueCatProductToName('learnrithmai_.:learnrithm2026', 'monthly plan', 'NG', 'NGN'))
      .toBe('Monthly Plan Africa');
    expect(mapRevenueCatProductToName('com.app.weekly.v1', 'weekly', 'US', 'USD'))
      .toBe('Weekly Plan Global');
    expect(mapRevenueCatProductToName('yearly_tier', null, 'IN', 'USD'))
      .toBe('Yearly Plan Asia');
  });

  it('falls back to the raw product id when no period is detectable', () => {
    expect(mapRevenueCatProductToName('00002', null, 'NG', 'NGN')).toBe('00002');
  });
});

describe('mapPaystackPlanToName', () => {
  it('maps NGN plans to Africa pricing names', () => {
    expect(mapPaystackPlanToName('monthly', 'Monthly Plan', 'NGN')).toBe('Monthly Plan Africa');
    expect(mapPaystackPlanToName('weekly', 'Discount', 'NGN')).toBe('Weekly Plan Africa');
  });
  it('falls back to the plan name when the interval is unknown', () => {
    expect(mapPaystackPlanToName('quarterly', 'Custom Plan', 'NGN')).toBe('Custom Plan');
  });
});

describe('billing reason mappers', () => {
  it('maps Polar reasons to initial/renewal', () => {
    expect(mapPolarBillingReason('purchase')).toBe('initial');
    expect(mapPolarBillingReason('subscription_create')).toBe('initial');
    expect(mapPolarBillingReason('subscription_cycle')).toBe('renewal');
    expect(mapPolarBillingReason(undefined)).toBe('initial');
  });
  it('maps RevenueCat types', () => {
    expect(mapRevenueCatBillingReason('RENEWAL')).toBe('renewal');
    expect(mapRevenueCatBillingReason('SUBSCRIPTION_EXTENDED')).toBe('renewal');
    expect(mapRevenueCatBillingReason('INITIAL_PURCHASE')).toBe('initial');
    expect(mapRevenueCatBillingReason('NON_TRIAL_CONVERSION')).toBe('initial');
  });
});

// ─── RevenueCat invoices ─────────────────────────────────────────────────────

describe('buildRevenueCatInvoice', () => {
  it('writes an invoice for a paid initial purchase', () => {
    const inv = buildRevenueCatInvoice(RC_PAID_INITIAL_EVENT, RC_USER);
    expect(inv).not.toBeNull();
    expect(inv!.status).toBe('paid');
    expect(inv!.amount).toBe(1500); // already major units in RC payloads
    expect(inv!.currency).toBe('NGN');
    expect(inv!.billingReason).toBe('initial');
    expect(inv!.product).toBe('Monthly Plan Africa');
    expect(inv!.subscriptionId).toBe('GPA.3360-3423-2242-21303'); // original_transaction_id
    expect(inv!.userId).toBe(RC_USER.id);
    expect(inv!.email).toBe('nelonwabude@gmail.com'); // subscriber_attributes.$email
    expect(inv!.subscriptionStartAt).toBe('2026-08-10T01:30:41.442Z');
    expect(inv!.subscriptionEndAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
  });

  it('writes a $0-but-real invoice for RENEWAL (honest amount, no price guessing)', () => {
    const inv = buildRevenueCatInvoice(RC_RENEWAL_EVENT, RC_USER);
    expect(inv).not.toBeNull();
    expect(inv!.amount).toBe(0);
    expect(inv!.billingReason).toBe('renewal');
    expect(inv!.subscriptionStartAt).toBe('2026-08-09T14:18:58.000Z');
    expect(inv!.subscriptionEndAt).toBe('2026-08-10T14:18:58.000Z');
  });

  it('produces NO invoice for a free trial start', () => {
    expect(buildRevenueCatInvoice(RC_TRIAL_INITIAL_EVENT, RC_USER)).toBeNull();
  });

  it('produces NO invoice for $0 promotional grants', () => {
    expect(buildRevenueCatInvoice({ ...RC_RENEWAL_EVENT, type: 'NON_RENEWING_PURCHASE' }, RC_USER)).toBeNull();
  });

  it('produces NO invoice for non-purchase events', () => {
    for (const t of ['CANCELLATION', 'EXPIRATION', 'BILLING_ISSUE', 'TRANSFER', 'TEST']) {
      expect(buildRevenueCatInvoice({ ...RC_RENEWAL_EVENT, type: t }, RC_USER)).toBeNull();
    }
  });

  it('is idempotent: identical retries build identical invoice ids', () => {
    const a = buildRevenueCatInvoice(RC_RENEWAL_EVENT, RC_USER);
    const b = buildRevenueCatInvoice({ ...RC_RENEWAL_EVENT }, RC_USER);
    expect(a!.id).toBe(b!.id);
    expect(a!.id).toBe(`rc_${RC_RENEWAL_EVENT.id}`);
  });
});

// ─── Polar invoices ──────────────────────────────────────────────────────────

describe('buildPolarOrderInvoice', () => {
  it('handles one-time orders: cents→dollars, uppercase currency, initial reason', () => {
    const inv = buildPolarOrderInvoice(POLAR_ONE_TIME_ORDER, null);
    expect(inv).not.toBeNull();
    expect(inv!.id).toBe('LEARNRITHMAI-0027'); // invoice_number when present
    expect(inv!.amount).toBe(27); // 2700 cents
    expect(inv!.currency).toBe('USD'); // 'usd' → 'USD'
    expect(inv!.billingReason).toBe('initial'); // "purchase"
    expect(inv!.product).toBe('INVOICE');
    expect(inv!.subscriptionId).toBe(POLAR_ONE_TIME_ORDER.id); // no subscription → order id
    expect(inv!.userId).toBe(''); // payer has no User row — invoice still written
    expect(inv!.email).toBe('kplimok367@gmail.com');
    expect(inv!.subscriptionStartAt).toBe('2026-09-17T14:54:35.206Z');
    expect(inv!.subscriptionEndAt).toBe('2026-09-17T14:54:35.206Z'); // one-time: no period
  });

  it('handles subscription first payment: $9.99 scale (the 999-cents-as-$999 bug class)', () => {
    const inv = buildPolarOrderInvoice(POLAR_SUB_FIRST_ORDER, { id: '68daad0847723b7d6225b5ff', email: 'devinmakoto@gmail.com' });
    expect(inv!.amount).toBe(9.99);
    expect(inv!.billingReason).toBe('initial'); // subscription_create
    expect(inv!.subscriptionId).toBe('42a83fb6-a897-4157-bfcf-b3f0e424ca8c');
    // period end derived from product recurring_interval (month) when absent
    expect(inv!.subscriptionEndAt).toBe('2026-01-03T06:00:24.622Z');
    expect(inv!.userId).toBe('68daad0847723b7d6225b5ff');
  });

  it('handles subscription renewal cycles as renewal', () => {
    const inv = buildPolarOrderInvoice(POLAR_SUB_RENEWAL_ORDER, null);
    expect(inv!.amount).toBe(0); // $0 renewal — honest, never guessed
    expect(inv!.billingReason).toBe('renewal'); // subscription_cycle
  });

  it('prefers embedded subscription period when the payload carries one', () => {
    const inv = buildPolarOrderInvoice({
      ...POLAR_SUB_FIRST_ORDER,
      subscription: {
        id: 'sub-1',
        current_period_start: '2025-12-03T06:00:24.000Z',
        current_period_end: '2026-01-03T06:00:24.000Z',
      },
    }, null);
    expect(inv!.subscriptionStartAt).toBe('2025-12-03T06:00:24.000Z');
    expect(inv!.subscriptionEndAt).toBe('2026-01-03T06:00:24.000Z');
  });

  it('returns null when there is no email to attribute the charge to', () => {
    expect(buildPolarOrderInvoice({ ...POLAR_ONE_TIME_ORDER, customer: {}, user: null }, null)).toBeNull();
  });

  it('is idempotent: invoice_number is deterministic per order', () => {
    const a = buildPolarOrderInvoice(POLAR_ONE_TIME_ORDER, null);
    const b = buildPolarOrderInvoice({ ...POLAR_ONE_TIME_ORDER }, null);
    expect(a!.id).toBe(b!.id);
  });
});

// ─── Paystack invoices ───────────────────────────────────────────────────────

describe('isPaystackSubscriptionPayment', () => {
  it('detects cron renewals (plan + invoice_action, NO planType)', () => {
    expect(isPaystackSubscriptionPayment(PAYSTACK_RECURRING_CHARGE)).toBe(true);
  });
  it('detects checkout charges via legacy metadata', () => {
    expect(isPaystackSubscriptionPayment(PAYSTACK_CHECKOUT_CHARGE)).toBe(true);
  });
  it('rejects one-off deposits (Telegram VIP etc.)', () => {
    expect(isPaystackSubscriptionPayment(PAYSTACK_ONE_OFF)).toBe(false);
    expect(isPaystackSubscriptionPayment({ id: 1, metadata: {}, customer: { email: 'x@y.z' } })).toBe(false);
  });
});

describe('buildPaystackChargeInvoice', () => {
  it('converts kobo→naira for subscription-cron renewals (the 59 missing charges)', () => {
    const inv = buildPaystackChargeInvoice(PAYSTACK_RECURRING_CHARGE, { id: 'u1', email: 'peter@learnrithm.com' });
    expect(inv).not.toBeNull();
    expect(inv!.id).toBe('inv_6545412158'); // deterministic — no Date.now() suffix
    expect(inv!.amount).toBe(101.53); // 10153 kobo
    expect(inv!.currency).toBe('NGN');
    expect(inv!.status).toBe('paid');
    expect(inv!.billingReason).toBe('renewal'); // metadata.invoice_action
    expect(inv!.product).toBe('Monthly Plan Africa');
    expect(inv!.subscriptionId).toBe('PLN_eyvleu5pikwqa55'); // plan code (no SUB_ on charge payloads)
    expect(inv!.cardBrand).toBe('verve debit'); // trimmed
    expect(inv!.cardLastFour).toBe('5186');
    expect(inv!.subscriptionStartAt).toBe('2026-09-10T17:45:46.000Z');
    expect(inv!.subscriptionEndAt).toBe('2026-10-10T17:45:46.000Z'); // +1 month
  });

  it('marks checkout-initiated charges as initial', () => {
    const inv = buildPaystackChargeInvoice(PAYSTACK_CHECKOUT_CHARGE, null);
    expect(inv!.billingReason).toBe('initial');
    expect(inv!.amount).toBe(1015.23); // 101523 kobo
    expect(inv!.product).toBe('Weekly Plan Africa');
  });

  it('email-resolved user wins over metadata.userId (F6 wrong-customer fix)', () => {
    const inv = buildPaystackChargeInvoice(
      PAYSTACK_CHECKOUT_CHARGE,
      { id: 'REAL-USER-ID', email: 'darasimioyetola42@gmail.com' },
    );
    expect(inv!.userId).toBe('REAL-USER-ID');
    // …but metadata.userId is still the fallback when no user row exists
    const noUser = buildPaystackChargeInvoice(PAYSTACK_CHECKOUT_CHARGE, null);
    expect(noUser!.userId).toBe('68b2ee6025b4cfea881ec1a3');
  });

  it('produces NO invoice for one-off payments', () => {
    expect(buildPaystackChargeInvoice(PAYSTACK_ONE_OFF, null)).toBeNull();
  });

  it('is idempotent: same transaction → same invoice id', () => {
    const a = buildPaystackChargeInvoice(PAYSTACK_RECURRING_CHARGE, null);
    const b = buildPaystackChargeInvoice({ ...PAYSTACK_RECURRING_CHARGE }, null);
    expect(a!.id).toBe(b!.id);
  });
});
