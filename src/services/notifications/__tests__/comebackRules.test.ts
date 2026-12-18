import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/config/db/prisma', () => {
  const mock = {
    userActivityEvent: { findFirst: vi.fn() },
    device: { findFirst: vi.fn() },
    notificationLog: { count: vi.fn(), findFirst: vi.fn() },
    xpEvent: { groupBy: vi.fn(), aggregate: vi.fn() },
    userCourse: { findMany: vi.fn() },
    course: { findUnique: vi.fn() },
    subtopicCompletion: { count: vi.fn() },
    userProgress: { findUnique: vi.fn() }
  };
  return { default: mock };
});

import prisma from '@/config/db/prisma';
import {
  comebackCandidate,
  weeklyRecapRule,
  leaderboardRule,
  continueCourseRule,
  levelCloseRule
} from '@/services/notifications/comebackRules';
import { NotificationReason, StreakStatus, limitReengagementToOne } from '@/notifications/constants';
import { DEFAULT_PREFS } from '@/services/notifications/learnerProfile';
import { cumulativeXpForLevel, xpForLevel } from '@/utils/xpLeveling';
import type { NotificationContext } from '@/notifications/types';

const mp = prisma as any;
// Wednesday 2026-12-16 15:00 UTC
const NOW = new Date('2026-12-16T15:00:00Z');
const daysAgo = (d: number, from = NOW) => new Date(from.getTime() - d * 86_400_000);

function ctx(over: Partial<NotificationContext> = {}): NotificationContext {
  const now = over.now ?? NOW;
  return {
    userId: 'u1',
    timezone: 'UTC',
    localDate: now.toISOString().slice(0, 10),
    localHour: now.getUTCHours(),
    now,
    currentStreak: 3,
    longestStreak: 5,
    streakStatus: StreakStatus.ACTIVE,
    lastLearningAt: daysAgo(3, now),
    unfinishedCourseCount: 1,
    unfinishedQuizCount: 0,
    preferredLearningHour: 14,
    notificationsToday: 0,
    recentNotificationReasons: [],
    prefs: { ...DEFAULT_PREFS },
    ...over
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  mp.userActivityEvent.findFirst.mockResolvedValue(null);
  mp.device.findFirst.mockResolvedValue(null);
  mp.notificationLog.count.mockResolvedValue(0);
  mp.notificationLog.findFirst.mockResolvedValue(null);
  mp.xpEvent.groupBy.mockResolvedValue([]);
  mp.xpEvent.aggregate.mockResolvedValue({ _sum: { amount: 0n } });
  mp.userCourse.findMany.mockResolvedValue([]);
  mp.course.findUnique.mockResolvedValue({ title: 'Algebra', mainTopic: 'Math' });
  mp.subtopicCompletion.count.mockResolvedValue(3);
  mp.userProgress.findUnique.mockResolvedValue(null);
});

describe('continueCourseRule', () => {
  it('fires for an idle unfinished course with the next lesson number', async () => {
    mp.userCourse.findMany.mockResolvedValue([{ courseId: 'c1' }]);
    const c = await continueCourseRule(ctx());
    expect(c?.reason).toBe(NotificationReason.COMEBACK_COURSE);
    expect(c?.entityId).toBe('c1');
    expect(c?.entityType).toBe('course');
    expect(c?.deepLink).toBe('learnrithm://course/c1');
    expect(`${c?.title} ${c?.body}`).toMatch(/Algebra|lesson 4/i);
  });
  it('skips a course nudged in the last 3 days', async () => {
    mp.userCourse.findMany.mockResolvedValue([{ courseId: 'c1' }]);
    mp.notificationLog.count.mockResolvedValue(1);
    expect(await continueCourseRule(ctx())).toBeUndefined();
  });
  it('waits for the usual hour', async () => {
    mp.userCourse.findMany.mockResolvedValue([{ courseId: 'c1' }]);
    expect(await continueCourseRule(ctx({ localHour: 10 }))).toBeUndefined();
  });
});

describe('levelCloseRule', () => {
  it('fires within 15% of the next level', async () => {
    const xp = cumulativeXpForLevel(6) - 10; // 10 XP short of level 6 (a level with no unlock)
    mp.userProgress.findUnique.mockResolvedValue({ currentXp: BigInt(xp) });
    const c = await levelCloseRule(ctx());
    expect(c?.reason).toBe(NotificationReason.COMEBACK_LEVEL_CLOSE);
    expect(`${c?.title} ${c?.body}`).toContain('10 XP');
    expect(`${c?.title} ${c?.body}`).toMatch(/level 6/i);
  });
  it('leaves a level that unlocks something to the XP_NEAR_LEVEL push', async () => {
    const xp = cumulativeXpForLevel(5) - 10; // level 5 unlocks a profile frame
    mp.userProgress.findUnique.mockResolvedValue({ currentXp: BigInt(xp) });
    expect(await levelCloseRule(ctx())).toBeUndefined();
  });
  it('does not fire when far from the next level or already learned today', async () => {
    mp.userProgress.findUnique.mockResolvedValue({ currentXp: BigInt(cumulativeXpForLevel(4)) });
    expect(await levelCloseRule(ctx())).toBeUndefined();
    mp.userProgress.findUnique.mockResolvedValue({ currentXp: BigInt(cumulativeXpForLevel(5) - 1) });
    expect(await levelCloseRule(ctx({ lastLearningAt: new Date(NOW.getTime() - 5 * 3_600_000) }))).toBeUndefined();
    expect(xpForLevel(4)).toBeGreaterThan(1);
  });
});

describe('weeklyRecapRule', () => {
  const SUNDAY = new Date('2026-12-20T19:00:00Z');
  it('fires Sunday evening with real weekly stats', async () => {
    mp.xpEvent.groupBy.mockResolvedValue([
      { source: 'lesson', _sum: { amount: 120n }, _count: { _all: 4 } },
      { source: 'quiz', _sum: { amount: 80n }, _count: { _all: 2 } }
    ]);
    const c = await weeklyRecapRule(ctx({ now: SUNDAY }));
    expect(c?.reason).toBe(NotificationReason.COMEBACK_WEEKLY_RECAP);
    expect(c?.body).toMatch(/4 lessons, 2 quizzes, 200 XP/);
  });
  it('is silent on other days / before 18:00', async () => {
    expect(await weeklyRecapRule(ctx())).toBeUndefined();
    expect(await weeklyRecapRule(ctx({ now: new Date('2026-12-20T12:00:00Z') }))).toBeUndefined();
  });
  it('becomes a fresh-week nudge when nothing happened, at most every 2 weeks', async () => {
    const c = await weeklyRecapRule(ctx({ now: SUNDAY }));
    expect(c?.reason).toBe(NotificationReason.COMEBACK_FRESH_WEEK);
    mp.notificationLog.count.mockResolvedValue(1);
    expect(await weeklyRecapRule(ctx({ now: SUNDAY }))).toBeUndefined();
  });
});

describe('leaderboardRule', () => {
  it('fires when someone passed the user since the last check', async () => {
    mp.xpEvent.aggregate.mockResolvedValue({ _sum: { amount: 100n } });
    mp.xpEvent.groupBy
      .mockResolvedValueOnce([{ userId: 'u2', _sum: { amount: 130n } }]) // ahead now
      .mockResolvedValueOnce([{ userId: 'u2', _sum: { amount: 90n } }]); // behind before
    const c = await leaderboardRule(ctx());
    expect(c?.reason).toBe(NotificationReason.COMEBACK_LEADERBOARD_PASSED);
  });
  it('does not fire when the leader was already ahead', async () => {
    mp.xpEvent.aggregate.mockResolvedValue({ _sum: { amount: 100n } });
    mp.xpEvent.groupBy
      .mockResolvedValueOnce([{ userId: 'u2', _sum: { amount: 130n } }])
      .mockResolvedValueOnce([{ userId: 'u2', _sum: { amount: 120n } }]);
    expect(await leaderboardRule(ctx())).toBeUndefined();
  });
  it('caps at twice a week and needs weekly XP', async () => {
    mp.notificationLog.count.mockResolvedValue(2);
    expect(await leaderboardRule(ctx())).toBeUndefined();
    mp.notificationLog.count.mockResolvedValue(0);
    expect(await leaderboardRule(ctx())).toBeUndefined(); // 0 XP this week
  });
});

describe('comebackCandidate (shared gates)', () => {
  beforeEach(() => mp.userCourse.findMany.mockResolvedValue([{ courseId: 'c1' }]));

  it('fires when eligible', async () => {
    expect((await comebackCandidate(ctx()))?.reason).toBe(NotificationReason.COMEBACK_COURSE);
  });
  it('respects quiet hours (outside 09–21 local)', async () => {
    expect(await comebackCandidate(ctx({ localHour: 22 }))).toBeUndefined();
    expect(await comebackCandidate(ctx({ localHour: 7 }))).toBeUndefined();
  });
  it('skips users active in the last 2h', async () => {
    mp.device.findFirst.mockResolvedValue({ id: 'd1' });
    expect(await comebackCandidate(ctx())).toBeUndefined();
  });
  it('sends at most one re-engagement push per day', async () => {
    mp.notificationLog.count.mockResolvedValueOnce(1); // group count today
    expect(await comebackCandidate(ctx())).toBeUndefined();
  });
  it('stops after 14 days of inactivity, except one "we miss you" at day 30', async () => {
    expect(await comebackCandidate(ctx({ lastLearningAt: daysAgo(20) }))).toBeUndefined();
    const c = await comebackCandidate(ctx({ lastLearningAt: daysAgo(30) }));
    expect(c?.reason).toBe(NotificationReason.COMEBACK_WE_MISS_YOU);
    mp.notificationLog.count.mockResolvedValue(0).mockResolvedValueOnce(0).mockResolvedValueOnce(1);
    expect(await comebackCandidate(ctx({ lastLearningAt: daysAgo(31) }))).toBeUndefined();
    expect(await comebackCandidate(ctx({ lastLearningAt: daysAgo(40) }))).toBeUndefined();
  });
  it('varies copy across users and days', async () => {
    const titles = new Set<string>();
    for (const userId of ['a', 'b', 'c', 'd']) {
      for (const d of [0, 1, 2]) {
        const now = new Date(NOW.getTime() + d * 86_400_000);
        const c = await continueCourseRule(ctx({ userId, now, lastLearningAt: daysAgo(3, now) }));
        titles.add(c!.title);
      }
    }
    expect(titles.size).toBeGreaterThan(1);
  });
});

describe('limitReengagementToOne', () => {
  it('keeps streak pushes and only the top re-engagement one', () => {
    const out = limitReengagementToOne([
      { reason: NotificationReason.STREAK_AT_RISK },
      { reason: NotificationReason.COMEBACK_COURSE },
      { reason: NotificationReason.REENGAGEMENT_HABIT }
    ]);
    expect(out.map((c) => c.reason)).toEqual([
      NotificationReason.STREAK_AT_RISK,
      NotificationReason.COMEBACK_COURSE
    ]);
  });
});
