// tests/utils/usageUtils.atomic.spec.ts
//
// B-9: incrementCourseCount / incrementQuizQuestionCount must (a) be atomic and
// (b) re-check the cap so concurrent requests cannot overshoot the free limit,
// while pro users (per the UNIFIED status) increment unconditionally.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { User } from '@prisma/client';

const { prismaMock, notifyApproaching, notifyReached, expoNotify } = vi.hoisted(() => ({
  prismaMock: {
    user: { findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    subscription: { findMany: vi.fn() },
  },
  notifyApproaching: vi.fn().mockResolvedValue(undefined),
  notifyReached: vi.fn().mockResolvedValue(undefined),
  expoNotify: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../src/config/db/prisma', () => ({ prisma: prismaMock, default: prismaMock }));
vi.mock('../../src/services/oneSignalService', () => ({
  notifyLimitApproaching: notifyApproaching,
  notifyLimitReached: notifyReached,
}));
vi.mock('../../src/services/expoNotificationService', () => ({
  sendExpoNotificationToUsers: expoNotify,
}));
vi.mock('../../src/utils/chalkLogger', () => ({
  default: {
    info: vi.fn(), success: vi.fn(), warning: vi.fn(), error: vi.fn(),
    debug: vi.fn(), warn: vi.fn(),
  },
}));

import { incrementCourseCount, incrementQuizQuestionCount } from '../../src/utils/usageUtils';

const FUTURE = new Date('2099-12-31T00:00:00Z');

function proUser() {
  return {
    id: 'u-pro', email: 'p@e.com', isPro: true, plan: 'charged_yearly',
    subscriptionStatus: 'active', subscriptionPlan: 'prod_y',
    subscriptionExpiresAt: FUTURE, subscriptionPurchasedAt: FUTURE,
    revenuecatEntitlements: ['pro'], revenuecatUserId: 'u-pro',
    coursesGeneratedCount: 99, quizQuestionsGeneratedCount: 999,
  } as any as User;
}
function freeUser(atCourseCap: number, atQuizCap: number) {
  return {
    id: 'u-free', email: 'f@e.com', isPro: false, plan: 'free',
    subscriptionStatus: null, subscriptionPlan: null,
    subscriptionExpiresAt: null, subscriptionPurchasedAt: null,
    revenuecatEntitlements: [], revenuecatUserId: null,
    coursesGeneratedCount: atCourseCap, quizQuestionsGeneratedCount: atQuizCap,
  } as any as User;
}

describe('B-9: atomic, cap-respecting increments', () => {
  beforeEach(() => vi.clearAllMocks());

  it('pro user: unconditional atomic increment (update, not updateMany)', async () => {
    prismaMock.user.findUnique.mockResolvedValue(proUser());
    prismaMock.subscription.findMany.mockResolvedValue([]);
    prismaMock.user.update.mockResolvedValue(proUser());

    await incrementCourseCount('u-pro');

    expect(prismaMock.user.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'u-pro' },
      data: { coursesGeneratedCount: { increment: 1 } },
    }));
    expect(prismaMock.user.updateMany).not.toHaveBeenCalled();
  });

  it('free user UNDER cap: conditional updateMany with the cap in the WHERE clause', async () => {
    prismaMock.user.findUnique
      .mockResolvedValueOnce(freeUser(2, 50)) // resolveEntitlement
      .mockResolvedValueOnce(freeUser(3, 51)); // re-read after increment
    prismaMock.subscription.findMany.mockResolvedValue([]);
    prismaMock.user.updateMany.mockResolvedValue({ count: 1 });

    await incrementCourseCount('u-free');

    const call = prismaMock.user.updateMany.mock.calls[0][0];
    expect(call.where.id).toBe('u-free');
    // cap (5) must appear as the lt bound, with null treated as 0
    expect(call.where.OR).toEqual([
      { coursesGeneratedCount: null },
      { coursesGeneratedCount: { lt: 5 } },
    ]);
    expect(call.data.coursesGeneratedCount).toEqual({ increment: 1 });
  });

  it('free user AT cap: updateMany matches nothing, counter NOT incremented, no throw', async () => {
    const atCap = freeUser(5, 100); // exactly at both caps
    // sticky: both reads (resolveEntitlement + re-read) return the at-cap user
    prismaMock.user.findUnique.mockResolvedValue(atCap);
    prismaMock.subscription.findMany.mockResolvedValue([]);
    prismaMock.user.updateMany.mockResolvedValue({ count: 0 }); // capped → no row touched

    const result = await incrementCourseCount('u-free');
    expect(result).toBeDefined();

    expect(prismaMock.user.updateMany).toHaveBeenCalled();
    const call = prismaMock.user.updateMany.mock.calls[0][0];
    // the lt bound is the cap, so count===5 does NOT match (5 < 5 is false)
    expect(call.where.OR).toEqual([
      { coursesGeneratedCount: null },
      { coursesGeneratedCount: { lt: 5 } },
    ]);
    // the unconditional update path is for pro users only
    expect(prismaMock.user.update).not.toHaveBeenCalled();
    // counter stays exactly at the cap (the return value is the authoritative re-read)
    expect(result.coursesGeneratedCount).toBe(5);
  });

  it('quiz increment for free user also re-checks the cap atomically', async () => {
    prismaMock.user.findUnique
      .mockResolvedValueOnce(freeUser(2, 50))
      .mockResolvedValueOnce(freeUser(3, 60));
    prismaMock.subscription.findMany.mockResolvedValue([]);
    prismaMock.user.updateMany.mockResolvedValue({ count: 1 });

    await incrementQuizQuestionCount('u-free', 10);

    const call = prismaMock.user.updateMany.mock.calls[0][0];
    expect(call.where.quizQuestionsGeneratedCount).toEqual({ lt: 100 });
    expect(call.data.quizQuestionsGeneratedCount).toEqual({ increment: 10 });
  });
});
