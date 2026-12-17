/**
 * Evening streak sweep: stage selection (catch-up + last call), per-user send
 * through the engine pipeline, and the "nudged today" gate for streak-saved.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/config/db/prisma', () => ({
  default: {
    notificationLog: { findMany: vi.fn(), findFirst: vi.fn() },
    user: { findUnique: vi.fn(), findMany: vi.fn() },
    device: { findMany: vi.fn() },
  },
}));
vi.mock('@/services/notifications/learnerProfile', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  buildNotificationContext: vi.fn(),
}));
vi.mock('@/services/notifications/sender', () => ({
  sendCandidate: vi.fn().mockResolvedValue({ sent: true, logId: 'log-1' }),
}));

import prisma from '@/config/db/prisma';
import { buildNotificationContext } from '@/services/notifications/learnerProfile';
import { sendCandidate } from '@/services/notifications/sender';
import {
  pickStreakStage,
  processStreakUser,
  wasStreakNudgedToday,
} from '@/services/scheduler/streakReminderService';
import { NotificationReason, StreakStatus } from '@/notifications/constants';
import { DEFAULT_PREFS } from '@/services/notifications/learnerProfile';

const mp = prisma as unknown as {
  notificationLog: { findMany: ReturnType<typeof vi.fn>; findFirst: ReturnType<typeof vi.fn> };
  user: { findUnique: ReturnType<typeof vi.fn> };
};
const NOW = new Date('2026-08-12T20:40:00Z');

function ctx(over: Record<string, unknown> = {}) {
  return {
    userId: 'u1',
    now: NOW,
    timezone: 'UTC',
    localDate: '2026-08-12',
    localHour: 21,
    currentStreak: 12,
    longestStreak: 12,
    streakStatus: StreakStatus.AT_RISK,
    unfinishedCourseCount: 0,
    unfinishedQuizCount: 0,
    notificationsToday: 0,
    recentNotificationReasons: [],
    prefs: { ...DEFAULT_PREFS },
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  (sendCandidate as ReturnType<typeof vi.fn>).mockResolvedValue({ sent: true, logId: 'log-1' });
});

describe('pickStreakStage', () => {
  const base = { now: NOW, atRiskSentAt: null, lastChanceSent: false };
  it('nothing before the evening window or inside quiet hours', () => {
    expect(pickStreakStage({ ...base, localHour: 19 })).toBeNull();
    expect(pickStreakStage({ ...base, localHour: 22 })).toBeNull();
    expect(pickStreakStage({ ...base, localHour: 3 })).toBeNull();
  });
  it('at-risk at 20:xx', () => {
    expect(pickStreakStage({ ...base, localHour: 20 })).toBe('at_risk');
  });
  it('catch-up: a missed 20:xx sweep is handled at 21:xx', () => {
    expect(pickStreakStage({ ...base, localHour: 21 })).toBe('at_risk');
  });
  it('last call only after the at-risk nudge, at 21:xx, with the minimum gap', () => {
    const sent50ago = new Date(NOW.getTime() - 50 * 60_000);
    const sent10ago = new Date(NOW.getTime() - 10 * 60_000);
    expect(pickStreakStage({ ...base, localHour: 21, atRiskSentAt: sent50ago })).toBe('last_chance');
    expect(pickStreakStage({ ...base, localHour: 21, atRiskSentAt: sent10ago })).toBeNull();
    expect(pickStreakStage({ ...base, localHour: 20, atRiskSentAt: sent50ago })).toBeNull();
    expect(
      pickStreakStage({ ...base, localHour: 21, atRiskSentAt: sent50ago, lastChanceSent: true })
    ).toBeNull();
  });
});

describe('processStreakUser', () => {
  it('catch-up sends STREAK_AT_RISK with escalating copy when nothing was sent today', async () => {
    (buildNotificationContext as ReturnType<typeof vi.fn>).mockResolvedValue(ctx());
    mp.notificationLog.findMany.mockResolvedValue([]);

    expect(await processStreakUser('u1', NOW)).toBe(true);
    const [candidate] = (sendCandidate as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(candidate.reason).toBe(NotificationReason.STREAK_AT_RISK);
    expect(`${candidate.title} ${candidate.body}`).toMatch(/12/);
  });

  it('sends the last call when the at-risk nudge went out an hour ago', async () => {
    (buildNotificationContext as ReturnType<typeof vi.fn>).mockResolvedValue(ctx());
    mp.notificationLog.findMany.mockResolvedValue([
      { idempotencyKey: 'u1:STREAK_AT_RISK:2026-08-12:none', sentAt: new Date(NOW.getTime() - 3_600_000), createdAt: NOW },
    ]);
    expect(await processStreakUser('u1', NOW)).toBe(true);
    const [candidate] = (sendCandidate as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(candidate.reason).toBe(NotificationReason.STREAK_LAST_CHANCE);
  });

  it('does nothing once both are sent (safe to run twice)', async () => {
    (buildNotificationContext as ReturnType<typeof vi.fn>).mockResolvedValue(ctx());
    mp.notificationLog.findMany.mockResolvedValue([
      { idempotencyKey: 'u1:STREAK_AT_RISK:2026-08-12:none', sentAt: new Date(NOW.getTime() - 3_600_000), createdAt: NOW },
      { idempotencyKey: 'u1:STREAK_LAST_CHANCE:2026-08-12:none', sentAt: NOW, createdAt: NOW },
    ]);
    expect(await processStreakUser('u1', NOW)).toBe(false);
    expect(sendCandidate).not.toHaveBeenCalled();
  });

  it('skips learners who already practised today (status not AT_RISK)', async () => {
    (buildNotificationContext as ReturnType<typeof vi.fn>).mockResolvedValue(
      ctx({ streakStatus: StreakStatus.ACTIVE })
    );
    expect(await processStreakUser('u1', NOW)).toBe(false);
    expect(sendCandidate).not.toHaveBeenCalled();
  });
});

describe('wasStreakNudgedToday', () => {
  it('looks up the at-risk / last-call keys for the learner’s LOCAL date', async () => {
    mp.user.findUnique.mockResolvedValue({ timezone: 'Pacific/Auckland' });
    mp.notificationLog.findFirst.mockResolvedValue({ id: 'x' });
    // 20:40 UTC on the 12th is already the 13th in Auckland.
    expect(await wasStreakNudgedToday('u1', NOW)).toBe(true);
    const where = mp.notificationLog.findFirst.mock.calls[0][0].where;
    expect(where.idempotencyKey.in).toEqual([
      'u1:STREAK_AT_RISK:2026-08-13:none',
      'u1:STREAK_LAST_CHANCE:2026-08-13:none',
    ]);
  });
  it('false when no nudge was sent', async () => {
    mp.user.findUnique.mockResolvedValue({ timezone: null });
    mp.notificationLog.findFirst.mockResolvedValue(null);
    expect(await wasStreakNudgedToday('u1', NOW)).toBe(false);
  });
});
