// tests/controllers/paystackWebhookController.spec.ts
import { describe, it, expect, vi, beforeEach } from 'vitest';

// vi.hoisted ensures the mock objects exist before the vi.mock factories run
// (vi.mock is hoisted above all imports by vitest's transform).
const { applyEntitlementSpy, notifyWelcomeProSpy, prismaMock } = vi.hoisted(() => ({
  applyEntitlementSpy: vi.fn(),
  notifyWelcomeProSpy: vi.fn().mockResolvedValue(undefined),
  prismaMock: {
    user: { findUnique: vi.fn(), update: vi.fn() },
    subscription: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
    subscriptionInvoice: { create: vi.fn(), upsert: vi.fn(), findFirst: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    webhookEvent: { findUnique: vi.fn(), upsert: vi.fn(), update: vi.fn() },
  },
}));

vi.mock('../../src/utils/paymentUtils', async (importActual) => {
  const actual = await importActual<typeof import('../../src/utils/paymentUtils')>();
  return { ...actual, applyUserEntitlement: applyEntitlementSpy };
});

// prisma.ts exports both `export { prisma }` and `export default prisma`;
// point both at the same mock so consumers using either import style see it.
vi.mock('../../src/config/db/prisma', () => ({ prisma: prismaMock, default: prismaMock }));

vi.mock('../../src/utils/paystackUtils', () => ({
  paystackService: {
    convertFromMinorUnits: vi.fn((v: number) => v / 100),
    convertFromKobo: vi.fn((v: number) => v / 100),
    generateManageLink: vi.fn().mockResolvedValue({ data: { link: 'https://manage.example.com' } }),
  },
}));

vi.mock('../../src/services/oneSignalService', () => ({
  notifyWelcomePro: notifyWelcomeProSpy,
}));

import { notifyWelcomePro } from '../../src/services/oneSignalService';
import { paystackWebhookHandler } from '../../src/controllers/paystack-webhook-controller';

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

describe('paystackWebhookHandler – entitlement wiring (B-1)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Idempotency check: no previously-processed event → handler runs.
    prismaMock.webhookEvent.findUnique.mockResolvedValue(null);
    prismaMock.webhookEvent.upsert.mockResolvedValue({});
    prismaMock.webhookEvent.update.mockResolvedValue({});
    // Default user lookup: returns a user with an id for entitlement writes.
    prismaMock.user.findUnique.mockResolvedValue({ id: 'user-123', email: 'user@example.com' });
    prismaMock.user.update.mockResolvedValue({});
    prismaMock.subscription.findUnique.mockResolvedValue(null);
    prismaMock.subscription.create.mockResolvedValue({ id: 'SUB_abc', subscriptionStartAt: new Date(), subscriptionRenewsAt: new Date() });
    prismaMock.subscription.update.mockResolvedValue({ id: 'SUB_abc' });
    prismaMock.subscriptionInvoice.create.mockResolvedValue({});
    prismaMock.subscriptionInvoice.upsert.mockResolvedValue({});
    prismaMock.subscriptionInvoice.findFirst.mockResolvedValue(null);
    prismaMock.subscriptionInvoice.update.mockResolvedValue({});
    prismaMock.subscriptionInvoice.updateMany.mockResolvedValue({ count: 0 });
  });

  describe('subscription.create (grant)', () => {
    it('calls applyUserEntitlement with isPro:true and mapped plan', async () => {
      const req = {
        body: {
          event: 'subscription.create',
          data: {
            id: 123,
            subscription_code: 'SUB_abc',
            customer: { id: 1, email: 'user@example.com' },
            plan: {
              id: 1,
              name: 'Monthly',
              plan_code: 'PLN_monthly',
              interval: 'monthly',
              amount: 1000,
            },
            status: 'active',
            next_payment_date: '2026-08-24T00:00:00.000Z',
          },
        },
      };

      const res = buildRes();
      await paystackWebhookHandler(req as any, res as any);

      expect(res.status).toHaveBeenCalledWith(200);
      // userId resolved from prisma.user.findUnique({ where: { email } })
      expect(prismaMock.user.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { email: 'user@example.com' } }),
      );
      expect(applyEntitlementSpy).toHaveBeenCalledWith(
        'user-123',
        expect.objectContaining({
          isPro: true,
          plan: 'charged_monthly',
          status: 'active',
        }),
      );
      // Bug fix (B-1): notifyWelcomePro must receive the resolved user id,
      // not the customer email (its signature is (userId: string)).
      expect(notifyWelcomePro).toHaveBeenCalledWith('user-123');
    });
  });

  describe('charge.success (grant)', () => {
    it('calls applyUserEntitlement with isPro:true from plan.interval (server truth)', async () => {
      const req = {
        body: {
          event: 'charge.success',
          data: {
            id: 456,
            customer: { id: 2, email: 'pro@example.com' },
            plan: {
              id: 2,
              name: 'Yearly',
              plan_code: 'PLN_yearly',
              interval: 'yearly',
              amount: 100000,
            },
            amount: 100000,
            status: 'success',
            paid_at: '2026-07-24T00:00:00.000Z',
            metadata: { planType: 'yearly', userId: 'user-123' },
          },
        },
      };

      // User lookup for this email returns a real user id.
      prismaMock.user.findUnique.mockResolvedValueOnce({
        id: 'user-456',
        email: 'pro@example.com',
      });

      const res = buildRes();
      await paystackWebhookHandler(req as any, res as any);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(prismaMock.user.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { email: 'pro@example.com' } }),
      );
      expect(applyEntitlementSpy).toHaveBeenCalledWith(
        'user-456',
        expect.objectContaining({
          isPro: true,
          plan: 'charged_yearly',
          status: 'active',
        }),
      );
    });
  });

  describe('subscription.disable (revoke)', () => {
    it('calls applyUserEntitlement with isPro:false and plan:"free"', async () => {
      const req = {
        body: {
          event: 'subscription.disable',
          data: {
            id: 789,
            subscription_code: 'SUB_ghi',
            customer: { id: 3, email: 'cancel@example.com' },
            status: 'cancelled',
          },
        },
      };

      prismaMock.user.findUnique.mockResolvedValueOnce({
        id: 'user-789',
        email: 'cancel@example.com',
      });

      const res = buildRes();
      await paystackWebhookHandler(req as any, res as any);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(prismaMock.user.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { email: 'cancel@example.com' } }),
      );
      expect(applyEntitlementSpy).toHaveBeenCalledWith(
        'user-789',
        expect.objectContaining({
          isPro: false,
          plan: 'free',
          status: 'canceled',
        }),
      );
    });
  });

  describe('user not found', () => {
    it('skips entitlement grant without throwing when user lookup misses', async () => {
      prismaMock.user.findUnique.mockResolvedValueOnce(null);

      const req = {
        body: {
          event: 'subscription.create',
          data: {
            id: 999,
            subscription_code: 'SUB_noone',
            customer: { id: 9, email: 'ghost@example.com' },
            plan: {
              id: 1,
              name: 'Monthly',
              plan_code: 'PLN_monthly',
              interval: 'monthly',
              amount: 1000,
            },
            status: 'active',
          },
        },
      };

      const res = buildRes();
      await paystackWebhookHandler(req as any, res as any);

      // Entitlement helper must NOT be called for an unknown user.
      expect(applyEntitlementSpy).not.toHaveBeenCalled();
      // Handler still completes successfully.
      expect(res.status).toHaveBeenCalledWith(200);
    });
  });
});
