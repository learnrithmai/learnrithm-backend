/**
 * candidates.ts tests (spec Phase 10/15/52).
 *
 * Mocks prisma. Covers the generator contract: each returns 0..1 candidates,
 * suppression rules honor timezone + config thresholds, deep links route
 * correctly, and a failure in one generator is isolated from the rest.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/config/db/prisma', () => {
  const mock = {
    userCourse: { findFirst: vi.fn() },
    course: { findUnique: vi.fn() },
    quizResult: { findFirst: vi.fn() }
  };
  return { default: mock };
});

import prisma from '@/config/db/prisma';
import {
  abandonedQuizCandidate,
  buildDeepLink,
  courseContinuationCandidate,
  dailyCandidate,
  findEntry,
  generateCandidates,
  milestoneCandidate,
  reengagementCandidate,
  streakAtRiskCandidate
} from '@/services/notifications/candidates';
import {
  NotificationReason,
  NotificationType,
  StreakStatus
} from '@/notifications/constants';
import type {
  NotificationContext,
  NotificationPreferenceFlags
} from '@/notifications/types';

// ─── mock handle ──────────────────────────────────────────────────────────────

const mp = prisma as unknown as {
  userCourse: { findFirst: ReturnType<typeof vi.fn> };
  course: { findUnique: ReturnType<typeof vi.fn> };
  quizResult: { findFirst: ReturnType<typeof vi.fn> };
};

// ─── fixtures ─────────────────────────────────────────────────────────────────

const basePrefs: NotificationPreferenceFlags = {
  enabled: true,
  learningReminders: true,
  courseReminders: true,
  quizReminders: true,
  streakReminders: true,
  milestones: true,
  reengagement: true,
  quietHoursEnabled: false,
  quietHoursStart: null,
  quietHoursEnd: null,
  preferredLocalHour: null,
  minHoursBetweenNotifications: 3,
  maxPerDay: 3
};

const NOW = new Date('2026-08-12T12:00:00Z');

function makeCtx(
  overrides: Partial<NotificationContext> = {}
): NotificationContext {
  const { prefs: prefsOverride, ...rest } = overrides;
  return {
    userId: 'u1',
    timezone: 'UTC',
    localDate: '2026-08-12',
    localHour: 12,
    now: NOW,
    currentStreak: 5,
    longestStreak: 10,
    streakStatus: StreakStatus.ACTIVE,
    unfinishedCourseCount: 0,
    unfinishedQuizCount: 0,
    notificationsToday: 0,
    recentNotificationReasons: [],
    prefs: {
      ...basePrefs,
      ...(prefsOverride as Partial<NotificationPreferenceFlags>)
    },
    ...rest
  } as NotificationContext;
}

/** Days-ago helper anchored to NOW, UTC day boundaries. */
function daysAgo(n: number): Date {
  return new Date(NOW.getTime() - n * 86_400_000);
}

beforeEach(() => {
  vi.clearAllMocks();
  mp.userCourse.findFirst.mockResolvedValue(null);
  mp.course.findUnique.mockResolvedValue(null);
  mp.quizResult.findFirst.mockResolvedValue(null);
});

// ─── buildDeepLink ────────────────────────────────────────────────────────────

describe('buildDeepLink', () => {
  it('routes dashboard-type notifications to the dashboard', () => {
    expect(buildDeepLink(NotificationType.DAILY_LEARNING)).toBe(
      'learnrithm://dashboard'
    );
    expect(buildDeepLink(NotificationType.REENGAGEMENT)).toBe(
      'learnrithm://dashboard'
    );
    expect(buildDeepLink(NotificationType.WELCOME_PRO)).toBe(
      'learnrithm://dashboard'
    );
  });

  it('routes streak notifications to /streak', () => {
    expect(buildDeepLink(NotificationType.STREAK_AT_RISK)).toBe(
      'learnrithm://streak'
    );
    expect(buildDeepLink(NotificationType.STREAK_EXTENDED)).toBe(
      'learnrithm://streak'
    );
    expect(buildDeepLink(NotificationType.STREAK_MILESTONE)).toBe(
      'learnrithm://streak'
    );
  });

  it('routes subscription to /pricing', () => {
    expect(buildDeepLink(NotificationType.SUBSCRIPTION)).toBe(
      'learnrithm://pricing'
    );
  });

  it('routes course notifications to /course/{id}, falling back to dashboard', () => {
    expect(
      buildDeepLink(NotificationType.COURSE_CONTINUATION, 'c123')
    ).toBe('learnrithm://course/c123');
    expect(buildDeepLink(NotificationType.COURSE_READY, 'c123')).toBe(
      'learnrithm://course/c123'
    );
    expect(buildDeepLink(NotificationType.COURSE_CONTINUATION)).toBe(
      'learnrithm://dashboard'
    );
  });

  it('routes abandoned lesson to /course/{id}/lesson/{topicId}', () => {
    expect(
      buildDeepLink(NotificationType.ABANDONED_LESSON, 'c1', {
        topicId: 't9'
      })
    ).toBe('learnrithm://course/c1/lesson/t9');
    // Missing topicId → degrade to course root.
    expect(buildDeepLink(NotificationType.ABANDONED_LESSON, 'c1')).toBe(
      'learnrithm://course/c1'
    );
    // Missing both → dashboard.
    expect(buildDeepLink(NotificationType.ABANDONED_LESSON)).toBe(
      'learnrithm://dashboard'
    );
  });

  it('routes quiz notifications to /quiz/{id}, falling back to dashboard', () => {
    expect(buildDeepLink(NotificationType.ABANDONED_QUIZ, 'q1')).toBe(
      'learnrithm://quiz/q1'
    );
    expect(buildDeepLink(NotificationType.QUIZ_READY, 'q1')).toBe(
      'learnrithm://quiz/q1'
    );
    expect(buildDeepLink(NotificationType.ABANDONED_QUIZ)).toBe(
      'learnrithm://dashboard'
    );
  });

  it('routes quiz-performance to /quiz-result/{resultId}, preferring extra.resultId', () => {
    expect(
      buildDeepLink(NotificationType.QUIZ_PERFORMANCE, 'entity', {
        resultId: 'r7'
      })
    ).toBe('learnrithm://quiz-result/r7');
    // Fallback to entityId when no extra.resultId.
    expect(
      buildDeepLink(NotificationType.QUIZ_PERFORMANCE, 'r7')
    ).toBe('learnrithm://quiz-result/r7');
    // Missing entirely → dashboard.
    expect(buildDeepLink(NotificationType.QUIZ_PERFORMANCE)).toBe(
      'learnrithm://dashboard'
    );
  });
});

// ─── findEntry ────────────────────────────────────────────────────────────────

describe('findEntry', () => {
  it('resolves a known reason to its template entry', () => {
    const entry = findEntry(NotificationReason.DAILY_LEARNING_HABIT);
    expect(entry).toBeDefined();
    expect(entry?.reason).toBe(NotificationReason.DAILY_LEARNING_HABIT);
  });

  it('prefers MILESTONE_TEMPLATES over the duplicate inside STREAK_TEMPLATES', () => {
    // Both arrays declare reason STREAK_MILESTONE. The milestone module is the
    // dedicated tier-scaled copy and must win — verified by its variant count
    // (MILESTONE_TEMPLATES carries 4 variants, STREAK_TEMPLATES' milestone
    // entry carries 3).
    const entry = findEntry(NotificationReason.STREAK_MILESTONE);
    expect(entry).toBeDefined();
    expect(entry?.variants.length).toBe(4);
    expect(entry?.id).toBe('streak.milestone');
  });

  it('returns undefined for an unknown reason', () => {
    // NotificationReason values are all mapped above, so sanity-check by
    // casting a bogus string.
    expect(findEntry('NO_SUCH_REASON' as NotificationReason)).toBeUndefined();
  });
});

// ─── dailyCandidate ───────────────────────────────────────────────────────────

describe('dailyCandidate', () => {
  it('is suppressed when the user already learned today in their TZ', async () => {
    const ctx = makeCtx({ lastLearningAt: NOW }); // same UTC day → same local day
    expect(await dailyCandidate(ctx)).toBeUndefined();
  });

  it('produces a daily candidate when the user has not learned today', async () => {
    const ctx = makeCtx({ lastLearningAt: daysAgo(1), currentStreak: 3 });
    const candidate = await dailyCandidate(ctx);
    expect(candidate).toBeDefined();
    expect(candidate?.type).toBe(NotificationType.DAILY_LEARNING);
    expect(candidate?.reason).toBe(NotificationReason.DAILY_LEARNING_HABIT);
    expect(candidate?.scheduledFor).toBe(NOW);
    expect(candidate?.deepLink).toBe('learnrithm://dashboard');
  });

  it('deep-links into the active course when one is present', async () => {
    const ctx = makeCtx({
      lastLearningAt: daysAgo(1),
      activeCourseId: 'c42'
    });
    const candidate = await dailyCandidate(ctx);
    expect(candidate?.deepLink).toBe('learnrithm://course/c42');
    expect(candidate?.entityId).toBe('c42');
    expect(candidate?.entityType).toBe('course');
  });
});

// ─── streakAtRiskCandidate ────────────────────────────────────────────────────

describe('streakAtRiskCandidate', () => {
  it('is suppressed unless the streak is AT_RISK', async () => {
    const ctx = makeCtx({ streakStatus: StreakStatus.ACTIVE });
    expect(await streakAtRiskCandidate(ctx)).toBeUndefined();
  });

  it('produces a candidate and links to /streak when AT_RISK', async () => {
    const ctx = makeCtx({
      streakStatus: StreakStatus.AT_RISK,
      currentStreak: 4,
      localHour: 21 // past the evening window → fires now
    });
    const candidate = await streakAtRiskCandidate(ctx);
    expect(candidate).toBeDefined();
    expect(candidate?.type).toBe(NotificationType.STREAK_AT_RISK);
    expect(candidate?.deepLink).toBe('learnrithm://streak');
    expect(candidate?.scheduledFor).toBe(NOW); // 21 >= 20 → no delay
  });

  it('delays the scheduled instant to the configured evening hour when earlier in the day', async () => {
    const ctx = makeCtx({
      streakStatus: StreakStatus.AT_RISK,
      localHour: 14 // 6h before the 20:00 window
    });
    const candidate = await streakAtRiskCandidate(ctx);
    expect(candidate).toBeDefined();
    // scheduledFor should be now + (20 − 14) hours.
    const expected = new Date(NOW.getTime() + 6 * 3_600_000);
    expect(candidate?.scheduledFor.toISOString()).toBe(expected.toISOString());
  });
});

// ─── courseContinuationCandidate ──────────────────────────────────────────────

describe('courseContinuationCandidate', () => {
  it('is suppressed when there is no unfinished UserCourse', async () => {
    mp.userCourse.findFirst.mockResolvedValue(null);
    const candidate = await courseContinuationCandidate(makeCtx());
    expect(candidate).toBeUndefined();
  });

  it('respects the min-days-since-open threshold (suppressed when too recent)', async () => {
    mp.userCourse.findFirst.mockResolvedValue({
      id: 'uc1',
      courseId: 'c1',
      lastAccessed: daysAgo(1), // 1 day < default 2-day threshold
      progress: 0.2
    });
    const candidate = await courseContinuationCandidate(makeCtx());
    expect(candidate).toBeUndefined();
  });

  it('builds a candidate with a course deep link when the threshold is met', async () => {
    mp.userCourse.findFirst.mockResolvedValue({
      id: 'uc1',
      courseId: 'c77',
      lastAccessed: daysAgo(5), // 5 days >= 2-day threshold
      progress: 0.4
    });
    mp.course.findUnique.mockResolvedValue({
      title: 'Algebra 101',
      mainTopic: 'Math'
    });

    const candidate = await courseContinuationCandidate(makeCtx());
    expect(candidate).toBeDefined();
    expect(candidate?.type).toBe(NotificationType.COURSE_CONTINUATION);
    expect(candidate?.entityId).toBe('c77');
    expect(candidate?.entityType).toBe('course');
    expect(candidate?.deepLink).toBe('learnrithm://course/c77');
    // Title made it into the rendered body.
    expect(candidate?.body).toContain('Algebra 101');
  });

  it('still produces a candidate when the Course lookup fails (best-effort title)', async () => {
    mp.userCourse.findFirst.mockResolvedValue({
      id: 'uc1',
      courseId: 'c77',
      lastAccessed: daysAgo(5),
      progress: 0.4
    });
    mp.course.findUnique.mockResolvedValue(null); // course row missing
    const candidate = await courseContinuationCandidate(makeCtx());
    expect(candidate).toBeDefined();
    expect(candidate?.entityId).toBe('c77');
  });
});

// ─── abandonedQuizCandidate ───────────────────────────────────────────────────

describe('abandonedQuizCandidate', () => {
  it('is suppressed when there is no incomplete QuizResult', async () => {
    mp.quizResult.findFirst.mockResolvedValue(null);
    const candidate = await abandonedQuizCandidate(makeCtx());
    expect(candidate).toBeUndefined();
  });

  it('builds a quiz candidate and delays the send past the grace window', async () => {
    const startedAt = new Date(NOW.getTime() - 30 * 60_000); // 30 min ago
    mp.quizResult.findFirst.mockResolvedValue({
      id: 'qr9',
      topic: 'Fractions',
      createdAt: startedAt
    });

    const candidate = await abandonedQuizCandidate(makeCtx());
    expect(candidate).toBeDefined();
    expect(candidate?.type).toBe(NotificationType.ABANDONED_QUIZ);
    expect(candidate?.entityId).toBe('qr9');
    expect(candidate?.entityType).toBe('quiz');
    expect(candidate?.deepLink).toBe('learnrithm://quiz/qr9');
    // scheduledFor = createdAt + 120 min (default abandonedQuizDelayMinutes).
    const expected = new Date(startedAt.getTime() + 120 * 60_000);
    expect(candidate?.scheduledFor.toISOString()).toBe(expected.toISOString());
    // topic surfaces in the copy.
    expect(candidate?.body).toContain('Fractions');
  });
});

// ─── reengagementCandidate ────────────────────────────────────────────────────

describe('reengagementCandidate', () => {
  it('is suppressed when the user learned today', async () => {
    const candidate = await reengagementCandidate(
      makeCtx({ lastLearningAt: NOW })
    );
    expect(candidate).toBeUndefined();
  });

  it('is suppressed when there is no learning history', async () => {
    const candidate = await reengagementCandidate(
      makeCtx({ lastLearningAt: undefined })
    );
    expect(candidate).toBeUndefined();
  });

  it('is suppressed past the max ladder day', async () => {
    const candidate = await reengagementCandidate(
      makeCtx({ lastLearningAt: daysAgo(8) }) // > reengagementMaxDay (7)
    );
    expect(candidate).toBeUndefined();
  });

  it('stage 1–2 days → REENGAGEMENT_UNFINISHED', async () => {
    const candidate = await reengagementCandidate(
      makeCtx({ lastLearningAt: daysAgo(2) })
    );
    expect(candidate).toBeDefined();
    expect(candidate?.reason).toBe(NotificationReason.REENGAGEMENT_UNFINISHED);
    expect(candidate?.type).toBe(NotificationType.REENGAGEMENT);
  });

  it('stage 3–5 days → REENGAGEMENT_HABIT', async () => {
    const candidate = await reengagementCandidate(
      makeCtx({ lastLearningAt: daysAgo(4) })
    );
    expect(candidate).toBeDefined();
    expect(candidate?.reason).toBe(NotificationReason.REENGAGEMENT_HABIT);
  });

  it('day 7 → REENGAGEMENT_FINAL', async () => {
    const candidate = await reengagementCandidate(
      makeCtx({ lastLearningAt: daysAgo(7) })
    );
    expect(candidate).toBeDefined();
    expect(candidate?.reason).toBe(NotificationReason.REENGAGEMENT_FINAL);
  });

  it('deep-links into the active course when one is present', async () => {
    const candidate = await reengagementCandidate(
      makeCtx({ lastLearningAt: daysAgo(2), activeCourseId: 'c3' })
    );
    expect(candidate?.deepLink).toBe('learnrithm://course/c3');
    expect(candidate?.entityId).toBe('c3');
  });
});

// ─── milestoneCandidate ───────────────────────────────────────────────────────

describe('milestoneCandidate', () => {
  it('is suppressed when the current streak is not a milestone', async () => {
    const candidate = await milestoneCandidate(makeCtx({ currentStreak: 5 }));
    expect(candidate).toBeUndefined();
  });

  it('produces a milestone candidate when the streak is a milestone', async () => {
    const candidate = await milestoneCandidate(
      makeCtx({ currentStreak: 7 }) // 7 is in the milestones list
    );
    expect(candidate).toBeDefined();
    expect(candidate?.type).toBe(NotificationType.STREAK_MILESTONE);
    expect(candidate?.reason).toBe(NotificationReason.STREAK_MILESTONE);
    expect(candidate?.deepLink).toBe('learnrithm://streak');
  });
});

// ─── generateCandidates ───────────────────────────────────────────────────────

describe('generateCandidates', () => {
  it('runs every generator and flattens the non-empty survivors', async () => {
    // Arrange: AT_RISK streak (candidate), milestone streak off, daily on
    // (learned yesterday), no abandoned course/quiz, re-engagement off.
    const ctx = makeCtx({
      streakStatus: StreakStatus.AT_RISK,
      currentStreak: 4,
      lastLearningAt: daysAgo(1),
      localHour: 21
    });
    mp.userCourse.findFirst.mockResolvedValue(null);
    mp.quizResult.findFirst.mockResolvedValue(null);

    const candidates = await generateCandidates(ctx);

    // AT_RISK streak + learned yesterday → streak-at-risk, daily, AND the day-1
    // re-engagement rung all fire (the ranker/eligibility filter downstream).
    const reasons = candidates.map((c) => c.reason).sort();
    expect(reasons).toEqual(
      [
        NotificationReason.STREAK_AT_RISK,
        NotificationReason.DAILY_LEARNING_HABIT,
        NotificationReason.REENGAGEMENT_UNFINISHED
      ].sort()
    );
  });

  it('isolates a failing generator — others still produce candidates', async () => {
    // userCourse.findFirst rejects → courseContinuationCandidate throws and is
    // caught; streak/daily/milestone candidates still come through.
    mp.userCourse.findFirst.mockRejectedValue(new Error('db down'));
    const ctx = makeCtx({
      streakStatus: StreakStatus.AT_RISK,
      currentStreak: 7, // milestone too
      lastLearningAt: daysAgo(1),
      localHour: 21
    });

    const candidates = await generateCandidates(ctx);
    const reasons = candidates.map((c) => c.reason);

    // No throw, and the independent candidates survived. COURSE_CONTINUATION
    // is absent because its generator blew up.
    expect(reasons).not.toContain(NotificationReason.COURSE_CONTINUATION);
    expect(reasons).toContain(NotificationReason.STREAK_AT_RISK);
    expect(reasons).toContain(NotificationReason.STREAK_MILESTONE);
    expect(reasons).toContain(NotificationReason.DAILY_LEARNING_HABIT);
  });

  it('returns an empty array when no generator produces a candidate', async () => {
    const ctx = makeCtx({
      streakStatus: StreakStatus.ACTIVE,
      currentStreak: 5,
      lastLearningAt: NOW // learned today → daily suppressed
    });
    const candidates = await generateCandidates(ctx);
    expect(candidates).toEqual([]);
  });
});
