// tests/utils/paymentUtils.entitlement.spec.ts
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { applyUserEntitlement } from '../../src/utils/paymentUtils';

// vi.hoisted ensures the mock object exists before the vi.mock factory runs
// (vi.mock is hoisted above all imports by vitest's transform).
const { prismaMock } = vi.hoisted(() => ({
  prismaMock: { user: { update: vi.fn() } },
}));

vi.mock('../../src/config/db/prisma', () => {
  // prisma.ts exports both `export { prisma }` and `export default prisma`;
  // point both at the same mock so consumers using either import style see it.
  return { prisma: prismaMock, default: prismaMock };
});

describe('applyUserEntitlement', () => {
  beforeEach(() => vi.clearAllMocks());

  it('grants pro on an active subscription', async () => {
    await applyUserEntitlement('user-1', {
      isPro: true, plan: 'charged_yearly', status: 'active',
      productId: 'prod_yearly', expiresAt: new Date('2026-12-31'), purchasedAt: new Date('2026-07-24'),
    });
    expect(prismaMock.user.update).toHaveBeenCalledWith({
      where: { id: 'user-1' },
      data: {
        isPro: true,
        plan: 'charged_yearly',
        subscriptionStatus: 'active',
        subscriptionPlan: 'prod_yearly',
        subscriptionExpiresAt: new Date('2026-12-31'),
        subscriptionPurchasedAt: new Date('2026-07-24'),
      },
    });
  });

  it('revokes pro on cancel/refund (plan → free)', async () => {
    await applyUserEntitlement('user-1', { isPro: false, plan: 'free', status: 'canceled' });
    const call = prismaMock.user.update.mock.calls[0][0];
    expect(call.data.isPro).toBe(false);
    expect(call.data.plan).toBe('free');
    expect(call.data.subscriptionStatus).toBe('canceled');
  });
});
