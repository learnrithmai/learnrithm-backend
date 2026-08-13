/**
 * RuleBasedRanker unit tests (spec Phase 16/52).
 * Covers the documented scoring rubric + ordering + daily-cap.
 */
import { describe, it, expect } from 'vitest';
import {
  NotificationReason,
  NotificationType,
  StreakStatus
} from '@/notifications/constants';
import type {
  NotificationCandidate,
  NotificationContext,
  NotificationPreferenceFlags
} from '@/notifications/types';
import { RuleBasedRanker, defaultRanker, scoreCandidate } from '@/services/notifications/ranker';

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

function makeCtx(
  overrides: Partial<NotificationContext> = {}
): NotificationContext {
  const { prefs: prefsOverride, ...rest } = overrides;
  return {
    userId: 'u1',
    timezone: 'America/New_York',
    localDate: '2026-08-12',
    localHour: 20,
    now: new Date('2026-08-12T20:00:00Z'),
    currentStreak: 8, // not a milestone (milestones: 1,3,7,14,…)
    longestStreak: 10,
    streakStatus: StreakStatus.ACTIVE,
    unfinishedCourseCount: 0,
    unfinishedQuizCount: 0,
    notificationsToday: 0,
    recentNotificationReasons: [],
    ...rest,
    prefs: { ...basePrefs, ...prefsOverride }
  } as NotificationContext;
}

function makeCandidate(
  overrides: Partial<NotificationCandidate> = {}
): NotificationCandidate {
  return {
    type: NotificationType.DAILY_LEARNING,
    reason: NotificationReason.DAILY_LEARNING_HABIT,
    priority: 5,
    title: 't',
    body: 'b',
    scheduledFor: new Date('2026-08-12T12:00:00Z'),
    ...overrides
  };
}

describe('scoreCandidate — rubric', () => {
  it('adds +3 for late-day streak-at-risk with a big streak', () => {
    const ctx = makeCtx({ currentStreak: 8, localHour: 20 });
    const c = makeCandidate({ reason: NotificationReason.STREAK_AT_RISK });
    expect(scoreCandidate(c, ctx)).toBe(8); // 5 + 3
  });

  it('does NOT apply the +3 when streak < 7', () => {
    const ctx = makeCtx({ currentStreak: 6, localHour: 20 });
    const c = makeCandidate({ reason: NotificationReason.STREAK_AT_RISK });
    expect(scoreCandidate(c, ctx)).toBe(5);
  });

  it('does NOT apply the +3 before localHour 18', () => {
    const ctx = makeCtx({ currentStreak: 30, localHour: 10 });
    const c = makeCandidate({ reason: NotificationReason.STREAK_AT_RISK });
    expect(scoreCandidate(c, ctx)).toBe(5); // no +3 (hour<18), no +2 (not STREAK_MILESTONE)
  });

  it('adds +2 for a streak milestone reason', () => {
    const ctx = makeCtx();
    const c = makeCandidate({ reason: NotificationReason.STREAK_MILESTONE });
    expect(scoreCandidate(c, ctx)).toBe(7); // 5 + 2
  });

  it('applies -2 repetition penalty when reason was recently shown', () => {
    const ctx = makeCtx({
      recentNotificationReasons: [NotificationReason.DAILY_LEARNING_HABIT]
    });
    const c = makeCandidate();
    expect(scoreCandidate(c, ctx)).toBe(3); // 5 - 2
  });

  it('adds +1 when candidate references unfinished course/quiz work', () => {
    const ctx = makeCtx();
    expect(scoreCandidate(makeCandidate({ entityType: 'course' }), ctx)).toBe(6);
    expect(scoreCandidate(makeCandidate({ entityType: 'quiz' }), ctx)).toBe(6);
    expect(scoreCandidate(makeCandidate({ entityType: 'other' }), ctx)).toBe(5);
  });

  it('applies -1 fatigue when notificationsToday >= 2', () => {
    expect(scoreCandidate(makeCandidate(), makeCtx({ notificationsToday: 2 }))).toBe(4);
    expect(scoreCandidate(makeCandidate(), makeCtx({ notificationsToday: 5 }))).toBe(4);
    expect(scoreCandidate(makeCandidate(), makeCtx({ notificationsToday: 1 }))).toBe(5);
  });
});

describe('RuleBasedRanker.rank — ordering', () => {
  it('ranks streak-at-risk above daily learning on a late day with a big streak', () => {
    const ctx = makeCtx({ currentStreak: 8, localHour: 20 });
    const streak = makeCandidate({
      type: NotificationType.STREAK_AT_RISK,
      reason: NotificationReason.STREAK_AT_RISK,
      priority: 5
    });
    const daily = makeCandidate({ priority: 5 });

    // Pass them in REVERSE order to prove the ranker reorders.
    const ranked = defaultRanker.rank([daily, streak], ctx);

    expect(ranked[0].reason).toBe(NotificationReason.STREAK_AT_RISK);
    expect(ranked[1].reason).toBe(NotificationReason.DAILY_LEARNING_HABIT);
    expect(ranked[0].score).toBe(8);
    expect(ranked[1].score).toBe(5);
  });

  it('lowers a recently-shown reason below an unseen one with equal base priority', () => {
    const ctx = makeCtx({
      recentNotificationReasons: [NotificationReason.DAILY_LEARNING_HABIT]
    });
    const seen = makeCandidate({ priority: 5 }); // score 5 - 2 = 3
    const unseen = makeCandidate({
      reason: NotificationReason.COURSE_CONTINUATION,
      entityType: 'course', // +1
      priority: 5 // → 6
    });

    const ranked = defaultRanker.rank([seen, unseen], ctx);
    expect(ranked[0].reason).toBe(NotificationReason.COURSE_CONTINUATION);
    expect(ranked[1].reason).toBe(NotificationReason.DAILY_LEARNING_HABIT);
  });

  it('tie-breaks by higher base priority when scores are equal', () => {
    const ctx = makeCtx({
      recentNotificationReasons: [NotificationReason.COURSE_CONTINUATION]
    });
    // A: base 5, untouched → 5
    const a = makeCandidate({ priority: 5 });
    // B: base 7, but -2 repetition → 5 (tie), higher base priority
    const b = makeCandidate({
      reason: NotificationReason.COURSE_CONTINUATION,
      priority: 7
    });

    const ranked = defaultRanker.rank([a, b], ctx);
    expect(ranked[0].reason).toBe(NotificationReason.COURSE_CONTINUATION);
    expect(ranked[0].score).toBe(5);
    expect(ranked[1].score).toBe(5);
  });

  it('tie-breaks by earlier scheduledFor when score and priority are equal', () => {
    const ctx = makeCtx();
    const early = makeCandidate({
      scheduledFor: new Date('2026-08-12T09:00:00Z')
    });
    const late = makeCandidate({
      scheduledFor: new Date('2026-08-12T18:00:00Z')
    });

    const ranked = defaultRanker.rank([late, early], ctx);
    expect(ranked[0].scheduledFor.getTime()).toBe(
      new Date('2026-08-12T09:00:00Z').getTime()
    );
  });
});

describe('RuleBasedRanker.rank — daily cap', () => {
  it('truncates to max(1, maxPerDay - notificationsToday)', () => {
    const ctx = makeCtx({
      notificationsToday: 1,
      prefs: { ...basePrefs, maxPerDay: 3 }
    });
    // cap = max(1, 3 - 1) = 2
    const cs = [
      makeCandidate({ priority: 5 }),
      makeCandidate({ priority: 4 }),
      makeCandidate({ priority: 3 }),
      makeCandidate({ priority: 2 })
    ];
    const ranked = defaultRanker.rank(cs, ctx);
    expect(ranked).toHaveLength(2);
    expect(ranked[0].priority).toBe(5);
    expect(ranked[1].priority).toBe(4);
  });

  it('always returns at least 1 when budget remains, even if maxPerDay == notificationsToday', () => {
    const ctx = makeCtx({
      notificationsToday: 3,
      prefs: { ...basePrefs, maxPerDay: 3 }
    });
    const ranked = defaultRanker.rank([makeCandidate()], ctx);
    expect(ranked).toHaveLength(1);
  });
});

describe('defaultRanker', () => {
  it('is an instance of RuleBasedRanker', () => {
    expect(defaultRanker).toBeInstanceOf(RuleBasedRanker);
  });
});
