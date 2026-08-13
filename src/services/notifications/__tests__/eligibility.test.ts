/**
 * Pure unit tests for the eligibility gate (spec Phase 13/32).
 *
 * `checkEligibility` is a pure function of (candidate, ctx) — every case below
 * constructs both inline, so no Prisma / DB / network is touched. The
 * DB-touching helpers (`hasValidDevice`, `alreadySentToday`) are intentionally
 * not exercised here.
 */
import { describe, it, expect } from 'vitest';
import {
  isInQuietHours,
  respectsMinSpacing,
  categoryEnabled,
  checkEligibility,
  computeIdempotencyKey
} from '@/services/notifications/eligibility';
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

// ─── Fixtures ────────────────────────────────────────────────────────────────

/** A fully-on preference set with no quiet hours and a 3/day, 3h cap. */
function makePrefs(
  overrides: Partial<NotificationPreferenceFlags> = {}
): NotificationPreferenceFlags {
  return {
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
    maxPerDay: 3,
    ...overrides
  };
}

/** A default candidate: a streak-at-risk reminder (category: streakReminders). */
function makeCandidate(
  overrides: Partial<NotificationCandidate> = {}
): NotificationCandidate {
  return {
    type: NotificationType.STREAK_AT_RISK,
    reason: NotificationReason.STREAK_AT_RISK,
    priority: 8,
    title: 'Keep your streak alive',
    body: 'One lesson today and your streak is safe.',
    scheduledFor: new Date('2026-08-12T20:00:00Z'),
    ...overrides
  };
}

/** A clean-slate context: no notifications today, no prior send. */
function makeCtx(
  overrides: Partial<NotificationContext> = {}
): NotificationContext {
  return {
    userId: 'u_123',
    timezone: 'Africa/Lagos',
    localDate: '2026-08-12',
    localHour: 12,
    now: new Date('2026-08-12T12:00:00Z'),
    currentStreak: 5,
    longestStreak: 12,
    streakStatus: StreakStatus.AT_RISK,
    unfinishedCourseCount: 1,
    unfinishedQuizCount: 0,
    notificationsToday: 0,
    recentNotificationReasons: [],
    prefs: makePrefs(),
    ...overrides
  };
}

// ─── isInQuietHours ──────────────────────────────────────────────────────────

describe('isInQuietHours', () => {
  describe('overnight wrap (22 → 8)', () => {
    const start = 22;
    const end = 8;
    // hours inside the window
    it.each([[23], [0], [7]])('hour %i → quiet (suppressed)', (hour) => {
      expect(isInQuietHours(hour, start, end)).toBe(true);
    });
    // hours outside the window
    it.each([[12], [9], [8], [21]])('hour %i → not quiet', (hour) => {
      expect(isInQuietHours(hour, start, end)).toBe(false);
    });
    // bounds: start inclusive, end exclusive
    it('treats the start bound (22) as quiet (inclusive)', () => {
      expect(isInQuietHours(22, start, end)).toBe(true);
    });
  });

  describe('same-day window (12 → 14)', () => {
    it.each([[12], [13]])('hour %i → quiet', (hour) => {
      expect(isInQuietHours(hour, 12, 14)).toBe(true);
    });
    it.each([[11], [14], [15]])('hour %i → not quiet', (hour) => {
      expect(isInQuietHours(hour, 12, 14)).toBe(false);
    });
  });

  it('returns false when either bound is null', () => {
    expect(isInQuietHours(23, null, 8)).toBe(false);
    expect(isInQuietHours(23, 22, null)).toBe(false);
    expect(isInQuietHours(23, null, null)).toBe(false);
  });

  it('returns false when start === end (zero-length window)', () => {
    expect(isInQuietHours(22, 22, 22)).toBe(false);
  });
});

// ─── respectsMinSpacing ──────────────────────────────────────────────────────

describe('respectsMinSpacing', () => {
  const now = new Date('2026-08-12T12:00:00Z');

  it('returns true when there was no prior notification', () => {
    expect(respectsMinSpacing(undefined, now, 3)).toBe(true);
  });

  it('returns true when minHours is zero / negative (check disabled)', () => {
    const last = new Date(now.getTime() - 1 * 3_600_000); // 1h ago
    expect(respectsMinSpacing(last, now, 0)).toBe(true);
    expect(respectsMinSpacing(last, now, -1)).toBe(true);
  });

  it('returns false when less than minHours has elapsed', () => {
    const last = new Date(now.getTime() - 1 * 3_600_000); // 1h ago
    expect(respectsMinSpacing(last, now, 3)).toBe(false);
  });

  it('returns true once minHours has fully elapsed', () => {
    const last = new Date(now.getTime() - 3 * 3_600_000); // exactly 3h
    expect(respectsMinSpacing(last, now, 3)).toBe(true);
  });

  it('returns true when comfortably past the minimum', () => {
    const last = new Date(now.getTime() - 4 * 3_600_000); // 4h
    expect(respectsMinSpacing(last, now, 3)).toBe(true);
  });
});

// ─── categoryEnabled ─────────────────────────────────────────────────────────

describe('categoryEnabled', () => {
  it('returns true when the category flag is on', () => {
    expect(categoryEnabled(NotificationType.STREAK_AT_RISK, makePrefs({ streakReminders: true }))).toBe(true);
  });

  it('returns false when the category flag is off', () => {
    expect(categoryEnabled(NotificationType.STREAK_AT_RISK, makePrefs({ streakReminders: false }))).toBe(false);
  });

  it('returns false when the global kill-switch is off, regardless of category', () => {
    expect(
      categoryEnabled(NotificationType.STREAK_AT_RISK, makePrefs({ enabled: false, streakReminders: true }))
    ).toBe(false);
  });

  it('respects the courseReminders flag for COURSE_CONTINUATION', () => {
    expect(categoryEnabled(NotificationType.COURSE_CONTINUATION, makePrefs({ courseReminders: false }))).toBe(false);
    expect(categoryEnabled(NotificationType.COURSE_CONTINUATION, makePrefs({ courseReminders: true }))).toBe(true);
  });
});

// ─── checkEligibility ────────────────────────────────────────────────────────

describe('checkEligibility', () => {
  it('is eligible on the happy path (all prefs on, no prior sends, mid-day)', () => {
    const decision = checkEligibility(makeCandidate(), makeCtx());
    expect(decision).toEqual({ eligible: true });
  });

  it('suppresses with "disabled" when the global kill-switch is off', () => {
    const decision = checkEligibility(
      makeCandidate(),
      makeCtx({ prefs: makePrefs({ enabled: false }) })
    );
    expect(decision).toEqual({ eligible: false, reason: 'disabled' });
  });

  it('suppresses with "category_disabled" when the category flag is off', () => {
    const decision = checkEligibility(
      makeCandidate({ type: NotificationType.STREAK_AT_RISK }),
      makeCtx({ prefs: makePrefs({ streakReminders: false }) })
    );
    expect(decision).toEqual({ eligible: false, reason: 'category_disabled' });
  });

  it('suppresses with "quiet_hours" during overnight quiet hours (hour 23, 22→8)', () => {
    const decision = checkEligibility(
      makeCandidate(),
      makeCtx({
        localHour: 23,
        prefs: makePrefs({ quietHoursEnabled: true, quietHoursStart: 22, quietHoursEnd: 8 })
      })
    );
    expect(decision).toEqual({ eligible: false, reason: 'quiet_hours' });
  });

  it('suppresses with "quiet_hours" at hour 7 (still inside 22→8)', () => {
    const decision = checkEligibility(
      makeCandidate(),
      makeCtx({
        localHour: 7,
        prefs: makePrefs({ quietHoursEnabled: true, quietHoursStart: 22, quietHoursEnd: 8 })
      })
    );
    expect(decision).toEqual({ eligible: false, reason: 'quiet_hours' });
  });

  it('does NOT suppress at hour 12 (outside 22→8) — quiet_hours ignored', () => {
    const decision = checkEligibility(
      makeCandidate(),
      makeCtx({
        localHour: 12,
        prefs: makePrefs({ quietHoursEnabled: true, quietHoursStart: 22, quietHoursEnd: 8 })
      })
    );
    expect(decision).toEqual({ eligible: true });
  });

  it('does NOT suppress at hour 9 (just after the window ends)', () => {
    const decision = checkEligibility(
      makeCandidate(),
      makeCtx({
        localHour: 9,
        prefs: makePrefs({ quietHoursEnabled: true, quietHoursStart: 22, quietHoursEnd: 8 })
      })
    );
    expect(decision).toEqual({ eligible: true });
  });

  it('a streak-at-risk reminder sent at the at-risk hour (20) passes when quiet hours are 22→8', () => {
    // Hour 20 is the configured streakAtRiskLocalHour; it must NOT collide
    // with a 22→8 quiet window.
    const decision = checkEligibility(
      makeCandidate(),
      makeCtx({
        localHour: 20,
        prefs: makePrefs({ quietHoursEnabled: true, quietHoursStart: 22, quietHoursEnd: 8 })
      })
    );
    expect(decision).toEqual({ eligible: true });
  });

  it('ignores quiet-hours bounds entirely when quietHoursEnabled is off', () => {
    const decision = checkEligibility(
      makeCandidate(),
      makeCtx({
        localHour: 23,
        prefs: makePrefs({ quietHoursEnabled: false, quietHoursStart: 22, quietHoursEnd: 8 })
      })
    );
    expect(decision).toEqual({ eligible: true });
  });

  it('suppresses with "daily_cap" when notificationsToday >= maxPerDay (non-urgent)', () => {
    const decision = checkEligibility(
      makeCandidate({ type: NotificationType.DAILY_LEARNING, reason: NotificationReason.DAILY_LEARNING_HABIT }),
      makeCtx({ notificationsToday: 3, prefs: makePrefs({ maxPerDay: 3 }) })
    );
    expect(decision).toEqual({ eligible: false, reason: 'daily_cap' });
  });

  it('URGENT (STREAK_AT_RISK) is exempt from the daily cap — the last-chance nudge still fires', () => {
    const decision = checkEligibility(
      makeCandidate(), // default fixture is STREAK_AT_RISK
      makeCtx({ notificationsToday: 5, prefs: makePrefs({ maxPerDay: 3 }) })
    );
    expect(decision).toEqual({ eligible: true });
  });

  it('is eligible when notificationsToday is below the cap', () => {
    const decision = checkEligibility(
      makeCandidate(),
      makeCtx({ notificationsToday: 2, prefs: makePrefs({ maxPerDay: 3 }) })
    );
    expect(decision).toEqual({ eligible: true });
  });

  it('suppresses with "min_spacing" when the last send was too recent (non-urgent)', () => {
    const now = new Date('2026-08-12T12:00:00Z');
    const last = new Date(now.getTime() - 1 * 3_600_000); // 1h ago
    const decision = checkEligibility(
      makeCandidate({ type: NotificationType.DAILY_LEARNING, reason: NotificationReason.DAILY_LEARNING_HABIT }),
      makeCtx({ now, lastNotificationAt: last, prefs: makePrefs({ minHoursBetweenNotifications: 3 }) })
    );
    expect(decision).toEqual({ eligible: false, reason: 'min_spacing' });
  });

  it('URGENT (STREAK_AT_RISK) is exempt from min spacing — fires even right after another send', () => {
    const now = new Date('2026-08-12T12:00:00Z');
    const last = new Date(now.getTime() - 30 * 60_000); // 30 min ago
    const decision = checkEligibility(
      makeCandidate(),
      makeCtx({ now, lastNotificationAt: last, prefs: makePrefs({ minHoursBetweenNotifications: 3 }) })
    );
    expect(decision).toEqual({ eligible: true });
  });

  it('is eligible once min spacing has elapsed', () => {
    const now = new Date('2026-08-12T12:00:00Z');
    const last = new Date(now.getTime() - 4 * 3_600_000); // 4h ago
    const decision = checkEligibility(
      makeCandidate(),
      makeCtx({ now, lastNotificationAt: last, prefs: makePrefs({ minHoursBetweenNotifications: 3 }) })
    );
    expect(decision).toEqual({ eligible: true });
  });

  it('returns the FIRST violation in priority order when multiple apply', () => {
    // disabled + category off + quiet hours + cap + spacing all violated:
    // 'disabled' must win (checked first).
    const now = new Date('2026-08-12T12:00:00Z');
    const last = new Date(now.getTime() - 1 * 3_600_000);
    const decision = checkEligibility(
      makeCandidate({ type: NotificationType.STREAK_AT_RISK }),
      makeCtx({
        now,
        localHour: 23,
        lastNotificationAt: last,
        notificationsToday: 99,
        prefs: makePrefs({
          enabled: false,
          streakReminders: false,
          quietHoursEnabled: true,
          quietHoursStart: 22,
          quietHoursEnd: 8,
          maxPerDay: 3,
          minHoursBetweenNotifications: 3
        })
      })
    );
    expect(decision).toEqual({ eligible: false, reason: 'disabled' });
  });

  it('returns "category_disabled" before quiet_hours when both apply', () => {
    const decision = checkEligibility(
      makeCandidate({ type: NotificationType.STREAK_AT_RISK }),
      makeCtx({
        localHour: 23,
        prefs: makePrefs({
          streakReminders: false,
          quietHoursEnabled: true,
          quietHoursStart: 22,
          quietHoursEnd: 8
        })
      })
    );
    expect(decision).toEqual({ eligible: false, reason: 'category_disabled' });
  });
});

// ─── computeIdempotencyKey ───────────────────────────────────────────────────

describe('computeIdempotencyKey', () => {
  it('is deterministic for the same (userId, reason, localDate, entityId)', () => {
    const ctx = makeCtx({ userId: 'u_1', localDate: '2026-08-12' });
    const candidate = makeCandidate({
      reason: NotificationReason.STREAK_AT_RISK,
      entityId: 'course_42'
    });
    expect(computeIdempotencyKey(candidate, ctx)).toBe('u_1:STREAK_AT_RISK:2026-08-12:course_42');
  });

  it('normalizes a missing entityId to "none"', () => {
    const ctx = makeCtx({ userId: 'u_1', localDate: '2026-08-12' });
    const candidate = makeCandidate({ entityId: undefined });
    expect(computeIdempotencyKey(candidate, ctx)).toBe('u_1:STREAK_AT_RISK:2026-08-12:none');
  });

  it('differs per entityId for the same user/day', () => {
    const ctx = makeCtx({ userId: 'u_1', localDate: '2026-08-12' });
    const a = computeIdempotencyKey(makeCandidate({ entityId: 'course_1' }), ctx);
    const b = computeIdempotencyKey(makeCandidate({ entityId: 'course_2' }), ctx);
    expect(a).not.toBe(b);
  });
});
