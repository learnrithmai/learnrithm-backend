/**
 * learnerProfile tests.
 *
 * Mocks prisma, deviceService.getNotificationPreference, and the three
 * activityService helpers learnerProfile consumes — so these tests exercise
 * buildNotificationContext's orchestration + the pure streakStatus derivation,
 * not the activityService queries (covered in activityService.test.ts).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/config/db/prisma', () => {
  const mock = {
    user: { findUnique: vi.fn() },
    userProgress: { findUnique: vi.fn() },
    userCourse: { findFirst: vi.fn(), count: vi.fn() },
    quizResult: { count: vi.fn() },
    course: { findUnique: vi.fn() },
    device: { count: vi.fn() },
    notificationLog: { findMany: vi.fn() },
  };
  return { default: mock };
});

vi.mock('@/services/deviceService', () => ({
  getNotificationPreference: vi.fn(),
}));

vi.mock('@/services/activityService', () => ({
  lastLearningAt: vi.fn(),
  preferredLearningHour: vi.fn(),
  countNotificationsToday: vi.fn(),
}));

import prisma from '@/config/db/prisma';
import { StreakStatus, NOTIFICATION_CONFIG } from '@/notifications/constants';
import {
  countNotificationsToday,
  lastLearningAt,
  preferredLearningHour,
} from '@/services/activityService';
import { getNotificationPreference } from '@/services/deviceService';
import {
  buildNotificationContext,
  deriveStreakStatus,
  normalizePrefs,
} from '@/services/notifications/learnerProfile';

const mp = prisma as unknown as {
  user: { findUnique: ReturnType<typeof vi.fn> };
  userProgress: { findUnique: ReturnType<typeof vi.fn> };
  userCourse: { findFirst: ReturnType<typeof vi.fn>; count: ReturnType<typeof vi.fn> };
  quizResult: { count: ReturnType<typeof vi.fn> };
  course: { findUnique: ReturnType<typeof vi.fn> };
  device: { count: ReturnType<typeof vi.fn> };
  notificationLog: { findMany: ReturnType<typeof vi.fn> };
};

const now = new Date('2026-01-15T12:00:00Z');

beforeEach(() => {
  vi.clearAllMocks();
  // Sensible defaults so each test overrides only what it asserts.
  mp.user.findUnique.mockResolvedValue({
    timezone: 'UTC',
    expoPushToken: 'ExponentPushToken[legacy]',
  });
  mp.userProgress.findUnique.mockResolvedValue(null);
  mp.userCourse.findFirst.mockResolvedValue(null);
  mp.userCourse.count.mockResolvedValue(0);
  mp.quizResult.count.mockResolvedValue(0);
  mp.course.findUnique.mockResolvedValue(null);
  mp.device.count.mockResolvedValue(0);
  mp.notificationLog.findMany.mockResolvedValue([]);
  (lastLearningAt as ReturnType<typeof vi.fn>).mockResolvedValue(null);
  (preferredLearningHour as ReturnType<typeof vi.fn>).mockResolvedValue(null);
  (countNotificationsToday as ReturnType<typeof vi.fn>).mockResolvedValue(0);
  (getNotificationPreference as ReturnType<typeof vi.fn>).mockResolvedValue({
    enabled: true,
    learningReminders: true,
  });
});

// ─── buildNotificationContext — gates ────────────────────────────────────────

describe('buildNotificationContext', () => {
  it('returns null when the user is missing', async () => {
    mp.user.findUnique.mockResolvedValue(null);
    expect(await buildNotificationContext('ghost', now)).toBeNull();
  });

  it('returns null when no push channel (no expoPushToken and no active Device)', async () => {
    mp.user.findUnique.mockResolvedValue({ timezone: 'UTC', expoPushToken: null });
    mp.device.count.mockResolvedValue(0);
    expect(await buildNotificationContext('u1', now)).toBeNull();
  });

  it('proceeds when an active Device exists even without a legacy expoPushToken', async () => {
    mp.user.findUnique.mockResolvedValue({ timezone: 'UTC', expoPushToken: null });
    mp.device.count.mockResolvedValue(1);
    const ctx = await buildNotificationContext('u1', now);
    expect(ctx).not.toBeNull();
    expect(ctx?.userId).toBe('u1');
  });

  it('returns null on an unexpected prisma failure (does not throw to caller)', async () => {
    mp.user.findUnique.mockRejectedValue(new Error('db down'));
    await expect(buildNotificationContext('u1', now)).resolves.toBeNull();
  });
});

// ─── buildNotificationContext — field population ─────────────────────────────

describe('buildNotificationContext — fields', () => {
  it('maps streak + active course (with Course title lookup)', async () => {
    mp.userProgress.findUnique.mockResolvedValue({
      currentStreak: 7,
      maxStreak: 30,
      lastActive: now,
      streakFreezeCount: 0,
      streakBrokenAt: null,
    });
    mp.userCourse.findFirst.mockResolvedValue({ courseId: 'c1' });
    mp.course.findUnique.mockResolvedValue({ title: 'Algebra 101', mainTopic: 'Math' });
    (lastLearningAt as ReturnType<typeof vi.fn>).mockResolvedValue(
      new Date('2026-01-15T10:00:00Z')
    );

    const ctx = await buildNotificationContext('u1', now);
    expect(ctx?.currentStreak).toBe(7);
    expect(ctx?.longestStreak).toBe(30);
    expect(ctx?.streakStatus).toBe(StreakStatus.ACTIVE);
    expect(ctx?.activeCourseId).toBe('c1');
    expect(ctx?.activeCourseName).toBe('Algebra 101');
    expect(ctx?.lastLearningAt).toEqual(new Date('2026-01-15T10:00:00Z'));
  });

  it('falls back to mainTopic when Course.title is absent', async () => {
    mp.userCourse.findFirst.mockResolvedValue({ courseId: 'c1' });
    mp.course.findUnique.mockResolvedValue({ title: null, mainTopic: 'Biology' });
    const ctx = await buildNotificationContext('u1', now);
    expect(ctx?.activeCourseName).toBe('Biology');
  });

  it('passes tz through to activityService helpers (no redundant User lookups)', async () => {
    mp.user.findUnique.mockResolvedValue({ timezone: 'Asia/Kolkata', expoPushToken: 'tok' });
    await buildNotificationContext('u1', now);
    expect(preferredLearningHour).toHaveBeenCalledWith('u1', 'Asia/Kolkata');
    // countNotificationsToday receives the localDate computed for that tz + tz.
    expect(countNotificationsToday).toHaveBeenCalledWith(
      'u1',
      expect.any(String),
      'Asia/Kolkata'
    );
  });

  it('maps recent notifications + reasons (most-recent first)', async () => {
    const d1 = new Date('2026-01-15T08:00:00Z');
    const d2 = new Date('2026-01-15T05:00:00Z');
    mp.notificationLog.findMany.mockResolvedValue([
      { reason: 'STREAK_AT_RISK', createdAt: d1 },
      { reason: 'DAILY_LEARNING_HABIT', createdAt: d2 },
    ]);
    const ctx = await buildNotificationContext('u1', now);
    expect(ctx?.lastNotificationAt).toEqual(d1);
    expect(ctx?.recentNotificationReasons).toEqual([
      'STREAK_AT_RISK',
      'DAILY_LEARNING_HABIT',
    ]);
  });

  it('normalizes prefs with defaults when deviceService returns a partial', async () => {
    (getNotificationPreference as ReturnType<typeof vi.fn>).mockResolvedValue({
      enabled: true,
      learningReminders: false,
    });
    const ctx = await buildNotificationContext('u1', now);
    expect(ctx?.prefs.enabled).toBe(true);
    expect(ctx?.prefs.learningReminders).toBe(false);
    expect(ctx?.prefs.courseReminders).toBe(true); // defaulted
    expect(ctx?.prefs.maxPerDay).toBe(NOTIFICATION_CONFIG.defaultMaxPerDay);
  });

  it('falls back to default prefs when deviceService throws', async () => {
    (getNotificationPreference as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error('prefs db down')
    );
    const ctx = await buildNotificationContext('u1', now);
    expect(ctx?.prefs).toEqual(normalizePrefs(null));
    expect(ctx?.prefs.enabled).toBe(true);
  });
});

// ─── deriveStreakStatus ──────────────────────────────────────────────────────

describe('deriveStreakStatus', () => {
  const base = (overrides: Partial<Parameters<typeof deriveStreakStatus>[0]>) => ({
    streakBrokenAt: null,
    freezeCount: 0,
    currentStreak: 5,
    lastLearning: new Date('2026-01-15T10:00:00Z'), // today in UTC
    localDate: '2026-01-15',
    tz: 'UTC',
    now: new Date('2026-01-15T12:00:00Z'),
    ...overrides,
  });

  it('ACTIVE when the learner studied today', () => {
    expect(deriveStreakStatus(base({}))).toBe(StreakStatus.ACTIVE);
  });

  it('ACTIVE when streak is 0 (nothing to lose) even if not studied today', () => {
    expect(
      deriveStreakStatus(
        base({ currentStreak: 0, lastLearning: new Date('2026-01-10T10:00:00Z') })
      )
    ).toBe(StreakStatus.ACTIVE);
  });

  it('AT_RISK when streak>=1, not studied today, no freeze', () => {
    expect(
      deriveStreakStatus(
        base({ lastLearning: new Date('2026-01-10T10:00:00Z') })
      )
    ).toBe(StreakStatus.AT_RISK);
  });

  it('PROTECTED when would-break and freezeCount>0 (freeze covers the miss)', () => {
    expect(
      deriveStreakStatus(
        base({
          lastLearning: new Date('2026-01-10T10:00:00Z'),
          freezeCount: 1,
        })
      )
    ).toBe(StreakStatus.PROTECTED);
  });

  it('BROKEN when streakBrokenAt is within the 48h restore window', () => {
    expect(
      deriveStreakStatus(
        base({
          now: new Date('2026-01-15T12:00:00Z'),
          streakBrokenAt: new Date('2026-01-15T00:00:00Z'), // 12h ago
          lastLearning: new Date('2026-01-14T10:00:00Z'), // hasn't returned since
        })
      )
    ).toBe(StreakStatus.BROKEN);
  });

  it('NOT broken once the learner has already returned (new streak underway)', () => {
    // Real-world case: break happened yesterday, but the user is back today
    // building a fresh streak. Sending "your streak ended" now would be stale
    // and demoralizing exactly when they've re-engaged.
    expect(
      deriveStreakStatus(
        base({
          now: new Date('2026-01-15T12:00:00Z'),
          streakBrokenAt: new Date('2026-01-14T22:00:00Z'), // 14h ago — inside window
          lastLearning: new Date('2026-01-15T08:00:00Z'), // ...but learned today
          currentStreak: 2,
        })
      )
    ).toBe(StreakStatus.ACTIVE);
  });

  it('BROKEN takes precedence over PROTECTED/AT_RISK', () => {
    expect(
      deriveStreakStatus(
        base({
          streakBrokenAt: new Date('2026-01-15T00:00:00Z'),
          lastLearning: new Date('2026-01-10T10:00:00Z'),
          freezeCount: 2,
        })
      )
    ).toBe(StreakStatus.BROKEN);
  });

  it('falls through to AT_RISK when streakBrokenAt is outside the restore window', () => {
    expect(
      deriveStreakStatus(
        base({
          now: new Date('2026-01-15T12:00:00Z'),
          streakBrokenAt: new Date('2026-01-10T00:00:00Z'), // 5+ days ago
          lastLearning: new Date('2026-01-10T10:00:00Z'),
        })
      )
    ).toBe(StreakStatus.AT_RISK);
  });

  it('respects TZ when deciding "learned today"', () => {
    // User in America/New_York (UTC-5 in January). now = 2026-01-15T12:00Z.
    // localDate in EST = 2026-01-15. A lastLearning at 2026-01-15T03:00Z is
    // 2026-01-14 22:00 EST → NOT today → AT_RISK.
    expect(
      deriveStreakStatus(
        base({
          tz: 'America/New_York',
          localDate: '2026-01-15',
          lastLearning: new Date('2026-01-15T03:00:00Z'),
          currentStreak: 3,
        })
      )
    ).toBe(StreakStatus.AT_RISK);
  });
});

// ─── normalizePrefs ──────────────────────────────────────────────────────────

describe('normalizePrefs', () => {
  it('returns defaults for null/undefined input', () => {
    expect(normalizePrefs(null).enabled).toBe(true);
    expect(normalizePrefs(undefined).maxPerDay).toBe(NOTIFICATION_CONFIG.defaultMaxPerDay);
  });

  it('preserves explicit values and fills gaps with defaults', () => {
    const p = normalizePrefs({ enabled: false, maxPerDay: 10 });
    expect(p.enabled).toBe(false);
    expect(p.maxPerDay).toBe(10);
    expect(p.learningReminders).toBe(true); // defaulted
    expect(p.minHoursBetweenNotifications).toBe(3); // defaulted
  });
});
