/**
 * Usage Tracking Utilities
 *
 * Handles atomic incrementing of usage counters and fetching usage statistics.
 * All operations are server-side to prevent client-side manipulation.
 *
 * ENTITLEMENT ENFORCEMENT (B-2): the free-tier cap and the per-call `canGenerate*`
 * checks all resolve "is this user pro?" through `getUnifiedSubscriptionStatus`
 * (RevenueCat isPro+expiry → Polar/Paystack active subs → legacy plan), so a paid
 * user is NEVER denied by a stale `isPro`/`plan` column. See paymentUtils.ts.
 */

import prisma from '@/config/db/prisma';
import { getFreeTierLimits } from '@/config/freeTierLimits';
import { notifyLimitApproaching, notifyLimitReached } from '@/services/oneSignalService';
import { sendExpoNotificationToUsers } from '@/services/expoNotificationService';
import logger from '@/utils/chalkLogger';
import { getUnifiedSubscriptionStatus } from '@/utils/paymentUtils';
import type { User } from '@prisma/client';
import { getBonusAllowance } from '@/services/xp/shop';

/**
 * Free-tier limits for ONE user: the configured caps (config/freeTierLimits.ts)
 * plus any allowance bought in the coin shop (+1 course, +25 quiz questions).
 */
export async function getEffectiveFreeTierLimits(userId: string): Promise<{ maxCourses: number; maxQuizQuestions: number; bonusCourses: number; bonusQuizQuestions: number }> {
  const base = getFreeTierLimits();
  const bonus = await getBonusAllowance(userId);
  return {
    maxCourses: base.maxCourses + bonus.bonusCourses,
    maxQuizQuestions: base.maxQuizQuestions + bonus.bonusQuizQuestions,
    bonusCourses: bonus.bonusCourses,
    bonusQuizQuestions: bonus.bonusQuizQuestions,
  };
}

export interface UsageStats {
  coursesGenerated: number;
  quizQuestionsGenerated: number;
  isPro: boolean;
  remainingCourses: number;
  remainingQuizQuestions: number;
  /** Free users: the cap in force, shop allowance included. */
  maxCourses?: number;
  maxQuizQuestions?: number;
}

/**
 * Fields required to evaluate the unified entitlement + usage counters.
 * Kept narrow so the enforcement query stays cheap.
 */
const ENTITLEMENT_SELECT = {
  id: true,
  email: true,
  isPro: true,
  plan: true,
  subscriptionStatus: true,
  subscriptionPlan: true,
  subscriptionExpiresAt: true,
  subscriptionPurchasedAt: true,
  revenuecatEntitlements: true,
  revenuecatUserId: true,
  coursesGeneratedCount: true,
  quizQuestionsGeneratedCount: true,
} as const;

type EntitlementUser = Pick<
  User,
  | 'id' | 'email' | 'isPro' | 'plan' | 'subscriptionStatus' | 'subscriptionPlan'
  | 'subscriptionExpiresAt' | 'subscriptionPurchasedAt' | 'revenuecatEntitlements'
  | 'revenuecatUserId' | 'coursesGeneratedCount' | 'quizQuestionsGeneratedCount'
>;

/**
 * Resolve a user's pro status via the SINGLE source of truth
 * (`getUnifiedSubscriptionStatus`). Used by every enforcement path in this file.
 */
async function resolveEntitlement(userId: string): Promise<{
  user: EntitlementUser;
  isPro: boolean;
}> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: ENTITLEMENT_SELECT,
  });
  if (!user) {
    throw new Error('User not found');
  }
  // getUnifiedSubscriptionStatus is self-sufficient: it fetches the user's
  // Polar/Paystack subscriptions when not passed explicitly.
  const status = await getUnifiedSubscriptionStatus(user as unknown as User);
  return { user, isPro: status.isPro };
}

/**
 * Increment user's course generation count atomically.
 *
 * B-9: the increment is a single conditional update that re-checks the cap, so
 * concurrent requests cannot blow past the free limit. Pro users (per the unified
 * status) increment unconditionally.
 *
 * @param userId - User's database ID
 * @returns Updated user object (current state after the attempt)
 */
export async function incrementCourseCount(userId: string) {
  const limits = await getEffectiveFreeTierLimits(userId);
  const { user, isPro } = await resolveEntitlement(userId);
  const currentCount = Number(user.coursesGeneratedCount ?? 0);

  let updatedUser;
  if (isPro) {
    // Pro: unconditional atomic increment.
    updatedUser = await prisma.user.update({
      where: { id: userId },
      data: { coursesGeneratedCount: { increment: 1 } },
      select: ENTITLEMENT_SELECT,
    });
  } else {
    // Free: atomic conditional increment — only increments if under cap.
    // Handles null counts (treated as 0) via the OR branch.
    const result = await prisma.user.updateMany({
      where: {
        id: userId,
        OR: [
          { coursesGeneratedCount: null },
          { coursesGeneratedCount: { lt: limits.maxCourses } },
        ],
      },
      data: { coursesGeneratedCount: { increment: 1 } },
    });
    // Re-read so callers always get the authoritative current state
    // (whether the increment applied or the user was already at cap).
    updatedUser = await prisma.user.findUnique({
      where: { id: userId },
      select: ENTITLEMENT_SELECT,
    });
    // If nothing was updated due to cap, currentCount is unchanged; otherwise +1.
    void result;
  }

  // Fire-and-forget usage limit notifications (free users only)
  if (!isPro && updatedUser) {
    const coursesGenerated = Number(updatedUser.coursesGeneratedCount ?? 0);
    const remainingCourses = Math.max(0, limits.maxCourses - coursesGenerated);
    const percentageUsed = (coursesGenerated / limits.maxCourses) * 100;

    // Send warning at 80% usage via both OneSignal and Expo
    if (percentageUsed >= 80 && remainingCourses > 0) {
      notifyLimitApproaching(userId, 'courses', Math.round(percentageUsed)).catch((error) => {
        logger.warn('[Usage] Failed to send OneSignal limit approaching notification:', error);
      });

      sendExpoNotificationToUsers(
        [userId],
        '📢 Course stash getting low!',
        `${remainingCourses} courses remaining. You\'re lowkey crushing it! Pro tip: Upgrade now to unlock unlimited learning! 💫`,
        { type: 'limit_warning', limitType: 'courses' }
      ).catch((error) => {
        logger.warn('[Usage] Failed to send Expo limit approaching notification:', error);
      });
    }

    // Send limit reached notification via both OneSignal and Expo
    if (remainingCourses === 0) {
      notifyLimitReached(userId, 'courses').catch((error) => {
        logger.warn('[Usage] Failed to send OneSignal limit reached notification:', error);
      });

      sendExpoNotificationToUsers(
        [userId],
        '⛔ Course limit hit! You\'ve been cooking!',
        'Free tier courses maxed out. Upgrade to Pro for unlimited courses and keep leveling up! 💪',
        { type: 'limit_reached', limitType: 'courses' }
      ).catch((error) => {
        logger.warn('[Usage] Failed to send Expo limit reached notification:', error);
      });
    }
  }

  void currentCount;
  return updatedUser;
}

/**
 * Increment user's quiz question generation count atomically.
 *
 * B-9: conditional update re-checks the cap; pro users increment unconditionally.
 *
 * @param userId - User's database ID
 * @param questionCount - Number of questions to increment (default: 1)
 * @returns Updated user object (current state after the attempt)
 */
export async function incrementQuizQuestionCount(
  userId: string,
  questionCount: number = 1
) {
  const limits = await getEffectiveFreeTierLimits(userId);
  const { user, isPro } = await resolveEntitlement(userId);
  const currentCount = Number(user.quizQuestionsGeneratedCount ?? 0);

  let updatedUser;
  if (isPro) {
    updatedUser = await prisma.user.update({
      where: { id: userId },
      data: { quizQuestionsGeneratedCount: { increment: questionCount } },
      select: ENTITLEMENT_SELECT,
    });
  } else {
    // Free: only increment if it would NOT exceed the cap.
    // The conditional updateMany is atomic, so concurrent quiz generation cannot
    // overshoot. (It may increment by less than requested when near the cap; the
    // authoritative remaining count is then re-read.)
    await prisma.user.updateMany({
      where: {
        id: userId,
        quizQuestionsGeneratedCount: { lt: limits.maxQuizQuestions },
      },
      data: { quizQuestionsGeneratedCount: { increment: questionCount } },
    });
    updatedUser = await prisma.user.findUnique({
      where: { id: userId },
      select: ENTITLEMENT_SELECT,
    });
  }

  // Fire-and-forget usage limit notifications (free users only)
  if (!isPro && updatedUser) {
    const questionsGenerated = Number(updatedUser.quizQuestionsGeneratedCount ?? 0);
    const remainingQuestions = Math.max(0, limits.maxQuizQuestions - questionsGenerated);
    const percentageUsed = (questionsGenerated / limits.maxQuizQuestions) * 100;

    // Send warning at 80% usage via both OneSignal and Expo
    if (percentageUsed >= 80 && remainingQuestions > 0) {
      notifyLimitApproaching(userId, 'quiz questions', Math.round(percentageUsed)).catch((error) => {
        logger.warn('[Usage] Failed to send OneSignal limit approaching notification:', error);
      });

      sendExpoNotificationToUsers(
        [userId],
        '📢 Heads up! Quiz limit approaching',
        `${remainingQuestions} questions remaining. You're lowkey killing it - consider upgrading to keep the streak alive! 🔥`,
        { type: 'limit_warning', limitType: 'quiz' }
      ).catch((error) => {
        logger.warn('[Usage] Failed to send Expo limit approaching notification:', error);
      });
    }

    // Send limit reached notification via both OneSignal and Expo
    if (remainingQuestions <= 0) {
      notifyLimitReached(userId, 'quiz questions').catch((error) => {
        logger.warn('[Usage] Failed to send OneSignal limit reached notification:', error);
      });

      sendExpoNotificationToUsers(
        [userId],
        '⛔ Quiz limit reached! No cap, you\'ve been grinding!',
        'Free tier quiz stash empty. Upgrade to Pro for unlimited quizzes and keep the streak alive! Let\'s gooo! 🚀',
        { type: 'limit_reached', limitType: 'quiz' }
      ).catch((error) => {
        logger.warn('[Usage] Failed to send Expo limit reached notification:', error);
      });
    }
  }

  void currentCount;
  return updatedUser;
}

/**
 * Get user's current usage statistics.
 * Calculates remaining quotas based on free tier limits.
 *
 * B-2: `isPro` comes from the unified entitlement check, not the raw `user.isPro`
 * column, so a paid user with a stale column is still treated as pro.
 *
 * @param userId - User's database ID
 * @returns User usage statistics
 */
export async function getUserUsageStats(userId: string): Promise<UsageStats> {
  const { user, isPro } = await resolveEntitlement(userId);

  const coursesGenerated = Number(user.coursesGeneratedCount ?? 0);
  const quizQuestionsGenerated = Number(user.quizQuestionsGeneratedCount ?? 0);
  const limits = isPro ? null : await getEffectiveFreeTierLimits(userId);

  return {
    coursesGenerated,
    quizQuestionsGenerated,
    isPro,
    remainingCourses: limits ? Math.max(0, limits.maxCourses - coursesGenerated) : Infinity,
    remainingQuizQuestions: limits ? Math.max(0, limits.maxQuizQuestions - quizQuestionsGenerated) : Infinity,
    ...(limits ? { maxCourses: limits.maxCourses, maxQuizQuestions: limits.maxQuizQuestions } : {}),
  };
}

/**
 * Check if user can generate a course.
 * Pro users always return true.
 *
 * @param userId - User's database ID
 * @returns Object with canGenerate flag and reason if blocked
 */
export async function canGenerateCourse(userId: string): Promise<{
  canGenerate: boolean;
  reason?: string;
  remainingQuota?: number;
}> {
  const stats = await getUserUsageStats(userId);

  if (stats.isPro) {
    return { canGenerate: true };
  }

  if (stats.remainingCourses <= 0) {
    return {
      canGenerate: false,
      reason: `Free tier limit reached: ${stats.maxCourses ?? getFreeTierLimits().maxCourses} courses maximum. Upgrade to Pro for unlimited course generation.`,
      remainingQuota: 0,
    };
  }

  return {
    canGenerate: true,
    remainingQuota: stats.remainingCourses
  };
}

/**
 * Check if user can generate quiz questions.
 * Pro users always return true.
 *
 * @param userId - User's database ID
 * @param questionCount - Number of questions user wants to generate
 * @returns Object with canGenerate flag and reason if blocked
 */
export async function canGenerateQuizQuestions(
  userId: string,
  questionCount: number
): Promise<{
  canGenerate: boolean;
  reason?: string;
  remainingQuota?: number;
  allowedQuestionCount?: number;
}> {
  const stats = await getUserUsageStats(userId);

  if (stats.isPro) {
    return { canGenerate: true, allowedQuestionCount: questionCount };
  }

  if (stats.remainingQuizQuestions <= 0) {
    return {
      canGenerate: false,
      reason: `Free tier limit reached: ${stats.maxQuizQuestions ?? getFreeTierLimits().maxQuizQuestions} quiz questions maximum. Upgrade to Pro for unlimited quiz generation.`,
      remainingQuota: 0,
    };
  }

  // Handle edge case: user has partial quota left
  if (questionCount > stats.remainingQuizQuestions) {
    return {
      canGenerate: false,
      reason: `Free tier limit: only ${stats.remainingQuizQuestions} questions remaining. Requested: ${questionCount}. Upgrade to Pro for unlimited quiz generation.`,
      remainingQuota: stats.remainingQuizQuestions,
      allowedQuestionCount: stats.remainingQuizQuestions,
    };
  }

  return {
    canGenerate: true,
    remainingQuota: stats.remainingQuizQuestions,
    allowedQuestionCount: questionCount,
  };
}
