// tests/controllers/polarWebhookController.spec.ts
import { describe, it, expect, vi, beforeEach } from 'vitest';

// vi.hoisted ensures the mock objects exist before vi.mock factories run
// (vi.mock is hoisted above all imports by vitest's transform).
const { applyEntitlementSpy, prismaMock, notifyWelcomeProSpy } = vi.hoisted(() => ({
  applyEntitlementSpy: vi.fn(),
  prismaMock: {
    user: { findUnique: vi.fn(), update: vi.fn() },
    subscription: { upsert: vi.fn() },
    subscriptionInvoice: { upsert: vi.fn(), updateMany: vi.fn() },
    userReferred: { findFirst: vi.fn() },
  },
  notifyWelcomeProSpy: vi.fn(),
}));

vi.mock('../../src/utils/paymentUtils', async (importActual) => {
  const actual = await importActual<typeof import('../../src/utils/paymentUtils')>();
  return { ...actual, applyUserEntitlement: applyEntitlementSpy };
});

vi.mock('../../src/config/db/prisma', () => ({ prisma: prismaMock, default: prismaMock }));

vi.mock('../../src/services/oneSignalService', () => ({
  notifyWelcomePro: notifyWelcomeProSpy,
}));

vi.mock('../../src/utils/chalkLogger', () => ({
  default: {
    info: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

import { polarWebhookHandler } from '../../src/controllers/polar-webhook-controller';

const mockUser = { id: 'user-123', email: 'user@example.com' };

const buildReqRes = (body: unknown) => {
  const req = { body } as any;
  const res = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn(),
  } as any;
  return { req, res };
};

describe('polarWebhookHandler — entitlement wiring (B-1)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.user.findUnique.mockResolvedValue(mockUser);
    prismaMock.subscription.upsert.mockResolvedValue({});
    prismaMock.subscriptionInvoice.upsert.mockResolvedValue({});
    prismaMock.subscriptionInvoice.updateMany.mockResolvedValue({});
    prismaMock.userReferred.findFirst.mockResolvedValue(null);
    notifyWelcomeProSpy.mockResolvedValue(undefined);
  });

  describe('grant sites — isPro:true', () => {
    it('subscription.created grants pro via applyUserEntitlement', async () => {
      const { req, res } = buildReqRes({
        type: 'subscription.created',
        data: {
          id: 'sub-1',
          status: 'active',
          customer: { email: 'user@example.com' },
          product: { id: 'prod-y', name: 'Yearly Plan' },
          recurring_interval: 'year',
          current_period_end: '2026-12-31T00:00:00Z',
          created_at: '2026-07-24T00:00:00Z',
        },
      });

      await polarWebhookHandler(req, res);

      expect(applyEntitlementSpy).toHaveBeenCalledWith(
        'user-123',
        expect.objectContaining({ isPro: true, plan: 'charged_yearly', status: 'active' })
      );
      expect(prismaMock.user.update).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('order.paid grants pro via applyUserEntitlement', async () => {
      const { req, res } = buildReqRes({
        type: 'order.paid',
        data: {
          id: 'order-1',
          total_amount: 9999,
          currency: 'USD',
          customer: { email: 'user@example.com' },
          product: { id: 'prod-y', name: 'Yearly Plan' },
          recurring_interval: 'year',
          current_period_end: '2026-12-31T00:00:00Z',
          created_at: '2026-07-24T00:00:00Z',
        },
      });

      await polarWebhookHandler(req, res);

      expect(applyEntitlementSpy).toHaveBeenCalledWith(
        'user-123',
        expect.objectContaining({ isPro: true, plan: 'charged_yearly', status: 'active' })
      );
      expect(prismaMock.user.update).not.toHaveBeenCalled();
    });

    it('subscription.updated active grants pro via applyUserEntitlement', async () => {
      const { req, res } = buildReqRes({
        type: 'subscription.updated',
        data: {
          id: 'sub-1',
          status: 'active',
          customer: { email: 'user@example.com' },
          product: { id: 'prod-y', name: 'Yearly Plan' },
          recurring_interval: 'year',
          current_period_end: '2026-12-31T00:00:00Z',
          created_at: '2026-07-24T00:00:00Z',
        },
      });

      await polarWebhookHandler(req, res);

      expect(applyEntitlementSpy).toHaveBeenCalledWith(
        'user-123',
        expect.objectContaining({ isPro: true, plan: 'charged_yearly', status: 'active' })
      );
      expect(prismaMock.user.update).not.toHaveBeenCalled();
    });
  });

  describe('revoke sites — isPro:false, plan:free', () => {
    it('subscription.updated canceled revokes via applyUserEntitlement', async () => {
      const { req, res } = buildReqRes({
        type: 'subscription.updated',
        data: {
          id: 'sub-1',
          status: 'canceled',
          customer: { email: 'user@example.com' },
          product: { id: 'prod-y', name: 'Yearly Plan' },
        },
      });

      await polarWebhookHandler(req, res);

      expect(applyEntitlementSpy).toHaveBeenCalledWith(
        'user-123',
        expect.objectContaining({ isPro: false, plan: 'free', status: 'canceled' })
      );
      expect(prismaMock.user.update).not.toHaveBeenCalled();
    });

    it('subscription.canceled revokes via applyUserEntitlement', async () => {
      const { req, res } = buildReqRes({
        type: 'subscription.canceled',
        data: {
          id: 'sub-1',
          status: 'canceled',
          customer: { email: 'user@example.com' },
        },
      });

      await polarWebhookHandler(req, res);

      expect(applyEntitlementSpy).toHaveBeenCalledWith(
        'user-123',
        expect.objectContaining({ isPro: false, plan: 'free', status: 'canceled' })
      );
      expect(prismaMock.user.update).not.toHaveBeenCalled();
    });

    it('subscription.canceled with a future period end keeps Pro until that date', async () => {
      const periodEnd = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString();
      const { req, res } = buildReqRes({
        type: 'subscription.canceled',
        data: {
          id: 'sub-2',
          status: 'canceled',
          current_period_end: periodEnd,
          recurring_interval: 'week',
          product: { id: 'prod-w', name: 'Learnrithm Pro Weekly', recurring_interval: 'week' },
          customer: { email: 'user@example.com' },
        },
      });

      await polarWebhookHandler(req, res);

      expect(applyEntitlementSpy).toHaveBeenCalledWith(
        'user-123',
        expect.objectContaining({ isPro: true, status: 'canceled', expiresAt: new Date(periodEnd) })
      );
      expect(applyEntitlementSpy).not.toHaveBeenCalledWith('user-123', expect.objectContaining({ isPro: false }));
    });

    it('subscription.canceled with a past period end revokes now', async () => {
      const { req, res } = buildReqRes({
        type: 'subscription.canceled',
        data: {
          id: 'sub-3',
          status: 'canceled',
          current_period_end: new Date(Date.now() - 60_000).toISOString(),
          customer: { email: 'user@example.com' },
        },
      });

      await polarWebhookHandler(req, res);

      expect(applyEntitlementSpy).toHaveBeenCalledWith(
        'user-123',
        expect.objectContaining({ isPro: false, plan: 'free', status: 'canceled' })
      );
    });

    it('order.refunded revokes with status expired', async () => {
      const { req, res } = buildReqRes({
        type: 'order.refunded',
        data: {
          id: 'order-1',
          customer: { email: 'user@example.com' },
          subscription_id: 'sub-1',
        },
      });

      await polarWebhookHandler(req, res);

      expect(applyEntitlementSpy).toHaveBeenCalledWith(
        'user-123',
        expect.objectContaining({ isPro: false, plan: 'free', status: 'expired' })
      );
      expect(prismaMock.user.update).not.toHaveBeenCalled();
    });
  });
});
