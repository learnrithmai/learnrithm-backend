/**
 * Usage Tracking Utilities
 *
 * Handles atomic incrementing of usage counters and fetching usage statistics.
 * All operations are server-side to prevent client-side manipulation.
 */

import prisma from '@/config/db/prisma';
import {
  getFreeTierLimits,
  getRemainingCourseQuota,
  getRemainingQuizQuestionQuota,
} from '@/config/freeTierLimits';
import { notifyLimitApproaching, notifyLimitReached } from '@/services/oneSignalService';
import { sendExpoNotificationToUsers } from '@/services/expoNotificationService';
import logger from '@/utils/chalkLogger';

export interface UsageStats {
  coursesGenerated: number;
  quizQuestionsGenerated: number;
  isPro: boolean;
  remainingCourses: number;
  remainingQuizQuestions: number;
}

/**
 * Increment user's course generation count atomically.
 * Uses Prisma's atomic increment to prevent race conditions.
 *
 * @param userId - User's database ID
 * @returns Updated user object
 */
export async function incrementCourseCount(userId: string) {
  const limits = getFreeTierLimits();
  const updatedUser = await prisma.user.update({
    where: { id: userId },
    data: {
      coursesGeneratedCount: {
        increment: 1,
      },
    },
    select: {
      id: true,
      coursesGeneratedCount: true,
      quizQuestionsGeneratedCount: true,
      isPro: true,
    },
  });

  // Fire-and-forget usage limit notifications
  if (!updatedUser.isPro) {
    const coursesGenerated = updatedUser.coursesGeneratedCount || 0;
    const remainingCourses = limits.maxCourses - coursesGenerated;
    const percentageUsed = (coursesGenerated / limits.maxCourses) * 100;

    // Send warning at 80% usage via both OneSignal and Expo
    if (percentageUsed >= 80 && remainingCourses > 0) {
      // OneSignal notification
      notifyLimitApproaching(userId, 'courses', Math.round(percentageUsed)).catch((error) => {
        logger.warn('[Usage] Failed to send OneSignal limit approaching notification:', error);
      });

      // Expo notification with Gen Z messaging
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
      // OneSignal notification
      notifyLimitReached(userId, 'courses').catch((error) => {
        logger.warn('[Usage] Failed to send OneSignal limit reached notification:', error);
      });

      // Expo notification with Gen Z messaging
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

  return updatedUser;
}

/**
 * Increment user's quiz question generation count atomically.
 * Uses Prisma's atomic increment to prevent race conditions.
 *
 * @param userId - User's database ID
 * @param questionCount - Number of questions to increment (default: 1)
 * @returns Updated user object
 */
export async function incrementQuizQuestionCount(
  userId: string,
  questionCount: number = 1
) {
  const limits = getFreeTierLimits();
  const updatedUser = await prisma.user.update({
    where: { id: userId },
    data: {
      quizQuestionsGeneratedCount: {
        increment: questionCount,
      },
    },
    select: {
      id: true,
      coursesGeneratedCount: true,
      quizQuestionsGeneratedCount: true,
      isPro: true,
    },
  });

  // Fire-and-forget usage limit notifications
  if (!updatedUser.isPro) {
    const questionsGenerated = updatedUser.quizQuestionsGeneratedCount || 0;
    const remainingQuestions = limits.maxQuizQuestions - questionsGenerated;
    const percentageUsed = (questionsGenerated / limits.maxQuizQuestions) * 100;

    // Send warning at 80% usage via both OneSignal and Expo
    if (percentageUsed >= 80 && remainingQuestions > 0) {
      // OneSignal notification
      notifyLimitApproaching(userId, 'quiz questions', Math.round(percentageUsed)).catch((error) => {
        logger.warn('[Usage] Failed to send OneSignal limit approaching notification:', error);
      });

      // Expo notification with Gen Z messaging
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
      // OneSignal notification
      notifyLimitReached(userId, 'quiz questions').catch((error) => {
        logger.warn('[Usage] Failed to send OneSignal limit reached notification:', error);
      });

      // Expo notification with Gen Z messaging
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

  return updatedUser;
}

/**
 * Get user's current usage statistics.
 * Calculates remaining quotas based on free tier limits.
 *
 * @param userId - User's database ID
 * @returns User usage statistics
 */
export async function getUserUsageStats(userId: string): Promise<UsageStats> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      coursesGeneratedCount: true,
      quizQuestionsGeneratedCount: true,
      isPro: true,
    },
  });

  if (!user) {
    throw new Error('User not found');
  }

  return {
    coursesGenerated: user.coursesGeneratedCount || 0,
    quizQuestionsGenerated: user.quizQuestionsGeneratedCount || 0,
    isPro: user.isPro,
    remainingCourses: user.isPro
      ? Infinity
      : getRemainingCourseQuota(user.coursesGeneratedCount || 0),
    remainingQuizQuestions: user.isPro
      ? Infinity
      : getRemainingQuizQuestionQuota(user.quizQuestionsGeneratedCount || 0),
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
      reason: 'Free tier limit reached: 5 courses maximum. Upgrade to Pro for unlimited course generation.',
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
      reason: 'Free tier limit reached: 100 quiz questions maximum. Upgrade to Pro for unlimited quiz generation.',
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