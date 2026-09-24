// tests/controllers/paystackWebhookFixes.spec.ts
//
// Regression tests for the 2026-09-23 Paystack integration fixes:
//   1. mapPlanTypeToEnum understands Paystack's "annually" interval
//      (₦25,000/year buyers were stamped plan 'free' with isPro:true).
//   2. convertFromMinorUnits is currency-aware (NGN kobo, USD cents, …).
//   3. derivePaystackSubscriptionId is retry-stable and per-customer
//      scoped (plan codes are shared by all subscribers).
//   4. subscription.disable with NO Subscription row still revokes the
//      entitlement (the old unconditional update threw P2025 first).
//   5. charge.success derives the granted plan from plan.interval (server
//      truth), ignoring a disagreeing client metadata.planType.
//   6. invoice.create is skipped when a paid invoice already covers the
//      period (charge.success + invoice.create double-row fix).
//
// No real Telegram sends: the notifier module is mocked AND the bot token
// is blanked.
process.env.TELEGRAM_BOT_TOKEN = '';

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { applyEntitlementSpy, prismaMock } = vi.hoisted(() => ({
  applyEntitlementSpy: vi.fn(),
  prismaMock: {
    user: { findUnique: vi.fn() },
    subscription: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
    subscriptionInvoice: { upsert: vi.fn(), findFirst: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    webhookEvent: { findUnique: vi.fn(), upsert: vi.fn(), update: vi.fn() },
  },
}));

vi.mock('../../src/utils/paymentUtils', async (importActual) => {
  const actual = await importActual<typeof import('../../src/utils/paymentUtils')>();
  return { ...actual, applyUserEntitlement: applyEntitlementSpy };
});

// prisma.ts exports both `export { prisma }` and `export default prisma`.
vi.mock('../../src/config/db/prisma', () => ({ prisma: prismaMock, default: prismaMock }));

// Keep the REAL pure helpers (convertFromMinorUnits) but stub the service
// instance so no live Paystack API call (generateManageLink) can happen.
vi.mock('../../src/utils/paystackUtils', async (importActual) => {
  const actual = await importActual<typeof import('../../src/utils/paystackUtils')>();
  return {
    ...actual,
    paystackService: {
      convertFromMinorUnits: actual.convertFromMinorUnits,
      convertFromKobo: (v: number) => v / 100,
      generateManageLink: vi.fn().mockResolvedValue({ data: { link: 'https://manage.example.com' } }),
    },
  };
});

vi.mock('../../src/services/oneSignalService', () => ({
  notifyWelcomePro: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../src/services/telegramPurchaseNotifier', () => ({
  notifyTelegramPurchase: vi.fn().mockResolvedValue(undefined),
}));

import {
  mapPlanTypeToEnum,
  derivePaystackSubscriptionId,
  paystackWebhookHandler,
} from '../../src/controllers/paystack-webhook-controller';
import { convertFromMinorUnits } from '../../src/utils/paystackUtils';

function buildRes() {
  const res = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  };
  return res as unknown as {
    status: ReturnType<typeof vi.fn>;
    json: ReturnType<typeof vi.fn>;
  };
}

// ---------------------------------------------------------------------------
// 1. mapPlanTypeToEnum — 'annually' is Paystack's yearly interval string
// ---------------------------------------------------------------------------

describe('mapPlanTypeToEnum', () => {
  it('maps Paystack "annually" to charged_yearly (was "free")', () => {
    expect(mapPlanTypeToEnum('annually')).toBe('charged_yearly');
  });

  it('maps the classic interval strings', () => {
    expect(mapPlanTypeToEnum('yearly')).toBe('charged_yearly');
    expect(mapPlanTypeToEnum('monthly')).toBe('charged_monthly');
    expect(mapPlanTypeToEnum('weekly')).toBe('charged_weekly');
  });

  it('falls back to free for unknown intervals', () => {
    expect(mapPlanTypeToEnum('fortnightly')).toBe('free');
  });
});

// ---------------------------------------------------------------------------
// 2. convertFromMinorUnits — currency-aware amount conversion
// ---------------------------------------------------------------------------

describe('convertFromMinorUnits', () => {
  it('converts NGN kobo to naira', () => {
    expect(convertFromMinorUnits(250000, 'NGN')).toBe(2500); // ₦2,500 monthly plan
  });

  it('converts USD cents to dollars (live USD plans, e.g. PLN_fy2fwmvqy3z0ffl)', () => {
    expect(convertFromMinorUnits(1000, 'USD')).toBe(10);
  });

  it('normalizes case and whitespace', () => {
    expect(convertFromMinorUnits(2500000, ' ngn ')).toBe(25000); // ₦25,000 yearly plan
    expect(convertFromMinorUnits(1000, 'usd')).toBe(10);
  });

  it('defaults to NGN (÷100) when currency is missing', () => {
    expect(convertFromMinorUnits(500000)).toBe(5000);
    expect(convertFromMinorUnits(500000, null)).toBe(5000);
    expect(convertFromMinorUnits(500000, undefined)).toBe(5000);
  });

  it('uses the ÷100 convention for unmapped currencies (GHS/ZAR/KES mapped, others default)', () => {
    expect(convertFromMinorUnits(1000, 'GHS')).toBe(10);
    expect(convertFromMinorUnits(1000, 'ZAR')).toBe(10);
    expect(convertFromMinorUnits(1000, 'KES')).toBe(10);
    expect(convertFromMinorUnits(1000, 'XYZ')).toBe(10);
  });
});

// ---------------------------------------------------------------------------
// 3. derivePaystackSubscriptionId — per-customer scoping + retry stability
// ---------------------------------------------------------------------------

describe('derivePaystackSubscriptionId', () => {
  const planOnlyPayment = (email: string) => ({
    plan: { plan_code: 'PLN_eyvleu5pikwqa55', interval: 'monthly' },
    customer: { email, customer_code: `CUS_${email.split('@')[0]}` },
    metadata: { planType: 'monthly', userId: 'u1' },
  });

  it('prefers the real Paystack subscription_code when present', () => {
    expect(
      derivePaystackSubscriptionId({
        ...planOnlyPayment('a@example.com'),
        subscription_code: 'SUB_abc',
      }),
    ).toBe('SUB_abc');

    expect(
      derivePaystackSubscriptionId({
        ...planOnlyPayment('a@example.com'),
        subscription: { subscription_code: 'SUB_def' },
      }),
    ).toBe('SUB_def');
  });

  it('scopes plan-only charges per customer: `${plan_code}:${customer_code|email}`', () => {
    expect(derivePaystackSubscriptionId(planOnlyPayment('peter@learnrithm.com'))).toBe(
      'PLN_eyvleu5pikwqa55:CUS_peter',
    );

    // No customer_code → email key.
    expect(
      derivePaystackSubscriptionId({
        plan: { plan_code: 'PLN_eyvleu5pikwqa55' },
        customer: { email: 'darasimioyetola42@gmail.com' },
      }),
    ).toBe('PLN_eyvleu5pikwqa55:darasimioyetola42@gmail.com');
  });

  it('different customers on the SAME plan get different ids (shared-plan-row bug)', () => {
    const peter = derivePaystackSubscriptionId({
      plan: { plan_code: 'PLN_j4x661p8objdmpy' },
      customer: { email: 'peter@learnrithm.com' },
    });
    const darasimi = derivePaystackSubscriptionId({
      plan: { plan_code: 'PLN_j4x661p8objdmpy' },
      customer: { email: 'darasimioyetola42@gmail.com' },
    });
    expect(peter).not.toEqual(darasimi);
  });

  it('derives the SAME id across webhook retries (no Date.now())', () => {
    const first = derivePaystackSubscriptionId(planOnlyPayment('retry@example.com'));
    const second = derivePaystackSubscriptionId(planOnlyPayment('retry@example.com'));
    expect(first).toEqual(second);
    expect(first).toBe('PLN_eyvleu5pikwqa55:CUS_retry');
    expect(first).not.toMatch(/\d{13}/); // no wall-clock timestamp embedded
  });

  it('falls back to a deterministic synthetic id for metadata-only payments', () => {
    const id = derivePaystackSubscriptionId({
      customer: { email: 'x@example.com' },
      metadata: { planType: 'yearly' },
    });
    expect(id).toBe('sub_x@example.com_yearly');
    expect(derivePaystackSubscriptionId({
      customer: { email: 'x@example.com' },
      metadata: { planType: 'yearly' },
    })).toBe(id);
  });
});

// ---------------------------------------------------------------------------
// 4–6. Webhook-handler behavior through the exported express handler
// ---------------------------------------------------------------------------

describe('paystackWebhookHandler – 2026-09 bugfixes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Idempotency: no previously-processed event.
    prismaMock.webhookEvent.findUnique.mockResolvedValue(null);
    prismaMock.webhookEvent.upsert.mockResolvedValue({});
    prismaMock.webhookEvent.update.mockResolvedValue({});
    prismaMock.user.findUnique.mockResolvedValue({ id: 'user-123', email: 'user@example.com' });
    prismaMock.subscription.findUnique.mockResolvedValue(null);
    prismaMock.subscription.create.mockResolvedValue({ id: 'SUB_x', subscriptionRenewsAt: '2026-10-01T00:00:00.000Z' });
    prismaMock.subscription.update.mockResolvedValue({ id: 'SUB_x' });
    prismaMock.subscriptionInvoice.upsert.mockResolvedValue({});
    prismaMock.subscriptionInvoice.findFirst.mockResolvedValue(null);
    prismaMock.subscriptionInvoice.update.mockResolvedValue({});
    prismaMock.subscriptionInvoice.updateMany.mockResolvedValue({ count: 0 });
  });

  it('subscription.disable with a MISSING Subscription row still revokes the entitlement', async () => {
    prismaMock.subscription.findUnique.mockResolvedValue(null); // no Subscription row
    prismaMock.user.findUnique.mockResolvedValue({ id: 'user-789', email: 'cancel@example.com' });

    const req = {
      body: {
        event: 'subscription.disable',
        data: {
          id: 789,
          subscription_code: 'SUB_ghost', // row for this id does not exist
          customer: { id: 3, email: 'cancel@example.com' },
          status: 'cancelled',
        },
      },
    };
    const res = buildRes();
    await paystackWebhookHandler(req as any, res as any);

    // The unconditional update used to throw P2025 here and the revoke
    // below it NEVER ran.
    expect(prismaMock.subscription.update).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(applyEntitlementSpy).toHaveBeenCalledWith('user-789', {
      isPro: false,
      plan: 'free',
      status: 'canceled',
    });
  });

  it('charge.success derives the plan from plan.interval (server truth) over client metadata', async () => {
    prismaMock.user.findUnique.mockResolvedValue({ id: 'user-456', email: 'buyer@example.com' });

    const req = {
      body: {
        event: 'charge.success',
        data: {
          id: 555001,
          customer: { id: 9, email: 'buyer@example.com', customer_code: 'CUS_buyer' },
          plan: {
            id: 2,
            name: 'Yearly Plan',
            plan_code: 'PLN_vyzugnhn5hionq5',
            interval: 'annually', // server truth
            amount: 2500000,
            currency: 'NGN',
          },
          amount: 2500000,
          currency: 'NGN',
          status: 'success',
          paid_at: '2026-09-23T10:00:00.000Z',
          next_payment_date: '2027-09-23T10:00:00.000Z',
          metadata: { planType: 'monthly', userId: 'user-456' }, // lying client
        },
      },
    };
    const res = buildRes();
    await paystackWebhookHandler(req as any, res as any);

    expect(res.status).toHaveBeenCalledWith(200);
    // 'annually' + server-wins → charged_yearly (was: 'free' from the
    // unmapped interval / 'charged_monthly' from client metadata).
    expect(applyEntitlementSpy).toHaveBeenCalledWith(
      'user-456',
      expect.objectContaining({ isPro: true, plan: 'charged_yearly', status: 'active' }),
    );

    // Per-customer subscription row (not the shared bare plan code).
    expect(prismaMock.subscription.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ id: 'PLN_vyzugnhn5hionq5:CUS_buyer' }),
      }),
    );

    // Invoice scoped to the same per-customer key.
    expect(prismaMock.subscriptionInvoice.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          subscriptionId: 'PLN_vyzugnhn5hionq5:CUS_buyer',
        }),
      }),
    );
  });

  it('invoice.create is skipped when a paid invoice already covers the period (double-row fix)', async () => {
    prismaMock.subscription.findUnique.mockResolvedValue({
      id: 'SUB_dup',
      userId: 'user-123',
      product: 'Monthly Plan Africa',
    });
    // charge.success already wrote a paid invoice for this period.
    prismaMock.subscriptionInvoice.findFirst.mockResolvedValue({
      id: 'inv_555001',
      status: 'paid',
      subscriptionStartAt: '2026-09-23T10:00:05.000Z',
    });

    const req = {
      body: {
        event: 'invoice.create',
        data: {
          id: 99001,
          subscription_code: 'SUB_dup',
          customer: { id: 1, email: 'user@example.com' },
          amount: 250000,
          currency: 'NGN',
          status: 'pending',
          period_start: '2026-09-23T10:00:00.000Z',
          period_end: '2026-10-23T10:00:00.000Z',
        },
      },
    };
    const res = buildRes();
    await paystackWebhookHandler(req as any, res as any);

    expect(prismaMock.subscriptionInvoice.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          subscriptionId: 'SUB_dup',
          status: 'paid',
        }),
      }),
    );
    expect(prismaMock.subscriptionInvoice.upsert).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('invoice.create writes a deterministic pending invoice when the period is unpaid', async () => {
    prismaMock.subscription.findUnique.mockResolvedValue({
      id: 'SUB_ok',
      userId: 'user-123',
      product: 'Monthly Plan Africa',
    });
    prismaMock.subscriptionInvoice.findFirst.mockResolvedValue(null);

    const req = {
      body: {
        event: 'invoice.create',
        data: {
          id: 99002,
          subscription_code: 'SUB_ok',
          customer: { id: 1, email: 'user@example.com' },
          amount: 250000,
          currency: 'NGN',
          status: 'pending',
          period_start: '2026-09-23T10:00:00.000Z',
          period_end: '2026-10-23T10:00:00.000Z',
        },
      },
    };
    const res = buildRes();
    await paystackWebhookHandler(req as any, res as any);

    expect(prismaMock.subscriptionInvoice.upsert).toHaveBeenCalledTimes(1);
    expect(prismaMock.subscriptionInvoice.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'inv_99002' },
        create: expect.objectContaining({
          id: 'inv_99002',
          status: 'pending',
          subscriptionId: 'SUB_ok',
          amount: 2500,
          currency: 'NGN',
        }),
      }),
    );
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('refund.processed for a subscription payment marks invoices refunded and revokes Pro', async () => {
    prismaMock.user.findUnique.mockResolvedValue({ id: 'user-777', email: 'refund@example.com' });
    prismaMock.subscriptionInvoice.updateMany.mockResolvedValue({ count: 1 });

    const req = {
      body: {
        event: 'refund.processed',
        data: {
          id: 555001,
          amount: 250000,
          currency: 'NGN',
          customer: { id: 5, email: 'refund@example.com' },
          transaction_reference: 'ref_abc',
          refund_reference: 'rfd_xyz',
          status: 'processed',
          plan: {
            plan_code: 'PLN_eyvleu5pikwqa55',
            interval: 'monthly',
            amount: 250000,
            currency: 'NGN',
          },
        },
      },
    };
    const res = buildRes();
    await paystackWebhookHandler(req as any, res as any);

    // Json-typed ids reject `in` filters — the handler marks refunds per-id
    // with explicit { equals } (matching the e2e-verified behavior).
    for (const invId of ['inv_555001', 'inv_failed_555001', 'inv_ref_abc']) {
      expect(prismaMock.subscriptionInvoice.updateMany).toHaveBeenCalledWith({
        where: { id: { equals: invId } },
        data: { status: 'refunded' },
      });
    }
    expect(applyEntitlementSpy).toHaveBeenCalledWith('user-777', {
      isPro: false,
      plan: 'free',
      status: 'refunded',
    });
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('the Stripe-ism event "invoice.payment_succeeded" is no longer dispatched', async () => {
    const req = {
      body: {
        event: 'invoice.payment_succeeded',
        data: {
          id: 111,
          subscription_code: 'SUB_x',
          customer: { id: 1, email: 'user@example.com' },
          amount: 250000,
          currency: 'NGN',
          status: 'success',
        },
      },
    };
    const res = buildRes();
    await paystackWebhookHandler(req as any, res as any);

    // Falls through to default (logged as unhandled): no subscription/
    // invoice writes, no entitlement changes, still 200 so Paystack
    // doesn't retry forever.
    expect(prismaMock.subscription.create).not.toHaveBeenCalled();
    expect(prismaMock.subscription.update).not.toHaveBeenCalled();
    expect(prismaMock.subscriptionInvoice.upsert).not.toHaveBeenCalled();
    expect(applyEntitlementSpy).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });
});
