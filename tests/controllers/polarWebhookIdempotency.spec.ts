// tests/controllers/polarWebhookIdempotency.spec.ts
//
// B-5: a retried Polar order.paid must NOT double-pay the referrer. The referral
// payout is guarded by claimWebhookEvent (unique on eventId), so the second call
// with the same order id skips the increment entirely.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Prisma } from '@prisma/client';

const { applyEntitlementSpy, prismaMock, notifyWelcomeProSpy } = vi.hoisted(() => ({
  applyEntitlementSpy: vi.fn().mockResolvedValue(undefined),
  prismaMock: {
    user: { findUnique: vi.fn() },
    subscription: { upsert: vi.fn() },
    subscriptionInvoice: { upsert: vi.fn() },
    userReferred: { findFirst: vi.fn() },
    partner: { findUnique: vi.fn(), update: vi.fn() },
    referralCode: { update: vi.fn() },
    webhookEvent: { create: vi.fn(), update: vi.fn(), upsert: vi.fn(), findUnique: vi.fn() },
  },
  notifyWelcomeProSpy: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../src/utils/paymentUtils', async (importActual) => {
  const actual = await importActual<typeof import('../../src/utils/paymentUtils')>();
  return { ...actual, applyUserEntitlement: applyEntitlementSpy };
});
vi.mock('../../src/config/db/prisma', () => ({ prisma: prismaMock, default: prismaMock }));
vi.mock('../../src/services/oneSignalService', () => ({ notifyWelcomePro: notifyWelcomeProSpy }));
vi.mock('../../src/utils/chalkLogger', () => ({
  default: {
    info: vi.fn(), success: vi.fn(), warning: vi.fn(), error: vi.fn(),
    debug: vi.fn(),
  },
}));

import { polarWebhookHandler } from '../../src/controllers/polar-webhook-controller';

const mockUser = { id: 'user-123', email: 'user@example.com' };
const mockReferrer = { id: 'partner-1', totalReferredUsers: 4 };
const mockUserReferred = { userId: 'user-123', partnerId: 'partner-1', refCodeUsed: 'CODE42' };

const buildReqRes = (body: unknown) => {
  const req = { body } as any;
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn() } as any;
  return { req, res };
};

const orderPaidBody = (orderId: string) => ({
  type: 'order.paid',
  data: {
    id: orderId,
    total_amount: 1000,
    currency: 'USD',
    customer: { email: 'user@example.com' },
    product: { id: 'prod-y', name: 'Monthly Plan' },
    recurring_interval: 'month',
    current_period_end: '2099-12-31T00:00:00Z',
    created_at: '2026-07-24T00:00:00Z',
  },
});

describe('B-5: Polar referral payout idempotency', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.user.findUnique.mockResolvedValue(mockUser);
    prismaMock.subscriptionInvoice.upsert.mockResolvedValue({});
    prismaMock.userReferred.findFirst.mockResolvedValue(mockUserReferred);
    prismaMock.partner.findUnique.mockResolvedValue(mockReferrer);
    prismaMock.partner.update.mockResolvedValue({});
    prismaMock.referralCode.update.mockResolvedValue({});
    prismaMock.webhookEvent.update.mockResolvedValue({});
  });

  it('pays the referrer on the first order.paid', async () => {
    prismaMock.webhookEvent.create.mockResolvedValue({}); // claim succeeds

    const { req, res } = buildReqRes(orderPaidBody('order-XYZ'));
    await polarWebhookHandler(req, res);

    expect(prismaMock.partner.update).toHaveBeenCalledTimes(1);
    expect(prismaMock.referralCode.update).toHaveBeenCalledTimes(1);
    // entitlement + invoice still wired
    expect(applyEntitlementSpy).toHaveBeenCalledWith('user-123', expect.objectContaining({ isPro: true }));
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('does NOT double-pay when the same order.paid is retried', async () => {
    // Second call: claimWebhookEvent.create throws P2002 (eventId already exists)
    const dup = new Prisma.PrismaClientKnownRequestError('unique constraint', {
      code: 'P2002',
      clientVersion: '6.19.0',
    });
    prismaMock.webhookEvent.create.mockRejectedValue(dup);

    const { req, res } = buildReqRes(orderPaidBody('order-XYZ')); // SAME order id
    await polarWebhookHandler(req, res);

    // referral increments skipped entirely
    expect(prismaMock.partner.update).not.toHaveBeenCalled();
    expect(prismaMock.referralCode.update).not.toHaveBeenCalled();
    // but the (idempotent) entitlement/invoice paths still run and 200 is returned
    expect(applyEntitlementSpy).toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });
});
