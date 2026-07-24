// tests/utils/entitlementAgreement.spec.ts
//
// THE KEY DELIVERABLE: proves the read-side divergence is gone.
//
// For a user in every entitlement state, ALL enforcement paths MUST agree:
//   1. getUnifiedSubscriptionStatus(user).isPro   (the unified source of truth)
//   2. isUserPro(user)                            (the predicate aiRateLimiter uses)
//   3. usageUtils.canGenerateCourse               (the free-tier course cap)
//   4. usageUtils.canGenerateQuizQuestions        (the free-tier quiz cap)
//
// States: RC-pro, Polar-active, Paystack-active (all "paid"), expired (B-3), free.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { User, Subscription } from '@prisma/client';

// --- Mocks (vi.hoisted so they exist before vi.mock factories run) ----------
const { prismaMock, notifyApproaching, notifyReached, expoNotify } = vi.hoisted(() => ({
  prismaMock: {
    user: {
      findUnique: vi.fn(),
      // for incrementCourseCount/incrementQuizQuestionCount atomic paths
      update: vi.fn(),
      updateMany: vi.fn(),
    },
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

import {
  getUnifiedSubscriptionStatus,
  isUserPro,
} from '../../src/utils/paymentUtils';
import {
  canGenerateCourse,
  canGenerateQuizQuestions,
} from '../../src/utils/usageUtils';

// --- Fixtures ----------------------------------------------------------------

const FUTURE = new Date('2099-12-31T00:00:00Z');
const PAST = new Date('2000-01-01T00:00:00Z');

type UserSeed = Partial<User>;

/** Minimum valid User overlaid with a seed (id/email required). */
function makeUser(id: string, email: string, seed: UserSeed = {}): User {
  return {
    id,
    email,
    isPro: false,
    plan: 'free',
    subscriptionStatus: null,
    subscriptionPlan: null,
    subscriptionExpiresAt: null,
    subscriptionPurchasedAt: null,
    revenuecatEntitlements: [],
    revenuecatUserId: null,
    coursesGeneratedCount: 0n,
    quizQuestionsGeneratedCount: 0n,
    createdAt: new Date(),
    lastLogin: new Date(),
    method: 'email',
    name: 'Test',
    isVerified: true,
    ...seed,
  } as unknown as User;
}

function makeSub(seed: Partial<Subscription> & { id: string }): Subscription {
  return {
    userId: 'u',
    email: 'u@e.com',
    status: 'active',
    product: 'Pro',
    subscriptionRenewsAt: FUTURE.toISOString(),
    subscriptionCreatedAt: FUTURE.toISOString(),
    subscriptionStartAt: FUTURE.toISOString(),
    trialEndsAt: null,
    cardBrand: null,
    cardLastFour: null,
    ...seed,
  } as unknown as Subscription;
}

/** Each case sets the prisma mock so the user is AT the free cap (5 courses / 100 q).
 *  Pro users must still be allowed at the cap; free users must be blocked. */
const FREE_COURSE_CAP = 5;
const FREE_QUIZ_CAP = 100;

interface StateCase {
  name: string;
  user: User;
  subs: Subscription[];
  expectedPro: boolean;
}

const STATES: StateCase[] = [
  {
    name: 'RevenueCat pro (isPro=true, future expiry)',
    user: makeUser('rc', 'rc@e.com', {
      isPro: true,
      plan: 'charged_yearly',
      subscriptionStatus: 'active',
      subscriptionExpiresAt: FUTURE,
      revenuecatEntitlements: ['pro'] as any,
    }),
    subs: [],
    expectedPro: true,
  },
  {
    name: 'Polar active (stale isPro=false, active web sub)',
    user: makeUser('polar', 'polar@e.com', {
      isPro: false, // stale — the divergence bug: raw isPro says free
      plan: 'free',
    }),
    subs: [
      makeSub({ id: 'sub-polar', userId: 'polar', email: 'polar@e.com', status: 'active' }),
    ],
    expectedPro: true,
  },
  {
    name: 'Paystack active/trialing (stale isPro=false)',
    user: makeUser('paystack', 'paystack@e.com', {
      isPro: false,
      plan: 'free',
    }),
    subs: [
      makeSub({
        id: 'sub-paystack',
        userId: 'paystack',
        email: 'paystack@e.com',
        status: 'trialing',
      }),
    ],
    expectedPro: true,
  },
  {
    name: 'EXPIRED (isPro=true but subscriptionExpiresAt in the past) — B-3',
    user: makeUser('expired', 'expired@e.com', {
      isPro: true, // entitlement not yet cleared (missed EXPIRATION webhook)
      plan: 'charged_yearly',
      subscriptionStatus: 'active',
      subscriptionExpiresAt: PAST, // expired at decision time
    }),
    subs: [],
    expectedPro: false, // must be denied — expiry checked at read time
  },
  {
    name: 'Free (isPro=false, plan=free, no subs)',
    user: makeUser('free', 'free@e.com', { isPro: false, plan: 'free' }),
    subs: [],
    expectedPro: false,
  },
];

describe('entitlement enforcement agreement (B-2 / B-3)', () => {
  beforeEach(() => vi.clearAllMocks());

  for (const s of STATES) {
    describe(`state: ${s.name}`, () => {
      beforeEach(() => {
        // usageUtils.getUserUsageStats fetches the user AT THE CAP so the cap is the
        // only thing that could block a free user. Pro users must still pass.
        const userAtCap: User = {
          ...s.user,
          coursesGeneratedCount: BigInt(FREE_COURSE_CAP),
          quizQuestionsGeneratedCount: BigInt(FREE_QUIZ_CAP),
        } as User;

        prismaMock.user.findUnique.mockImplementation((args: any) => {
          // getUserUsageStats queries by id; return the at-cap user.
          if (args?.where?.id === s.user.id) return Promise.resolve(userAtCap);
          return Promise.resolve(null);
        });
        prismaMock.subscription.findMany.mockResolvedValue(s.subs);
      });

      it(`getUnifiedSubscriptionStatus().isPro === ${s.expectedPro}`, async () => {
        const status = await getUnifiedSubscriptionStatus(s.user);
        expect(status.isPro).toBe(s.expectedPro);
      });

      it(`isUserPro (aiRateLimiter's predicate) === ${s.expectedPro}`, async () => {
        expect(await isUserPro(s.user)).toBe(s.expectedPro);
      });

      it(`canGenerateCourse agrees (pro=${s.expectedPro})`, async () => {
        const r = await canGenerateCourse(s.user.id);
        // At the cap: pro users may generate; free users are blocked.
        expect(r.canGenerate).toBe(s.expectedPro);
      });

      it(`canGenerateQuizQuestions agrees (pro=${s.expectedPro})`, async () => {
        const r = await canGenerateQuizQuestions(s.user.id, 1);
        expect(r.canGenerate).toBe(s.expectedPro);
      });
    });
  }

  // Explicit regression assertions for the two most important classes.
  it('Polar-active is NOT denied by the raw isPro check (the "paid but denied" bug)', async () => {
    const polar = STATES.find((s) => s.name.startsWith('Polar'))!;
    // raw user.isPro is false, yet unified enforcement must grant pro
    expect(polar.user.isPro).toBe(false);
    // isUserPro self-fetches subscriptions — mock MUST be in place before the call
    prismaMock.subscription.findMany.mockResolvedValue(polar.subs);
    expect(await isUserPro(polar.user)).toBe(true);
    prismaMock.user.findUnique.mockResolvedValue({
      ...polar.user,
      coursesGeneratedCount: BigInt(FREE_COURSE_CAP),
      quizQuestionsGeneratedCount: BigInt(FREE_QUIZ_CAP),
    } as User);
    expect((await canGenerateCourse(polar.user.id)).canGenerate).toBe(true);
  });

  it('Expired RC entitlement is denied even though isPro flag is still true (B-3)', async () => {
    const exp = STATES.find((s) => s.name.startsWith('EXPIRED'))!;
    expect(exp.user.isPro).toBe(true);
    expect(await isUserPro(exp.user)).toBe(false);
    prismaMock.user.findUnique.mockResolvedValue({
      ...exp.user,
      coursesGeneratedCount: BigInt(FREE_COURSE_CAP),
      quizQuestionsGeneratedCount: BigInt(FREE_QUIZ_CAP),
    } as User);
    prismaMock.subscription.findMany.mockResolvedValue(exp.subs);
    expect((await canGenerateCourse(exp.user.id)).canGenerate).toBe(false);
  });
});
