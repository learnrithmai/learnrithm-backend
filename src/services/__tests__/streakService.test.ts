/**
 * streakService + streakReminderService tests.
 *
 * Covers the contracts that matter:
 *   - applyStreakAdvanceOnActivity: idempotent same-day, extend write, race
 *     retry, freeze decrement, milestone notification, never-throws.
 *   - runStreakAtRiskSweep: only fires at the configured local hour + dedups
 *     via NotificationLog.idempotencyKey.
 *
 * prisma + notificationRouter are mocked; streakEngine runs real (pure + easy
 * to drive deterministically with known Date/timezone inputs).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { Mock } from 'vitest';

// ─── Module mocks (hoisted) ──────────────────────────────────────────────────

vi.mock('@/config/db/prisma', () => {
  const prisma = {
    userProgress: { findUnique: vi.fn(), updateMany: vi.fn() },
    user: { findUnique: vi.fn(), findMany: vi.fn() },
    userActivityEvent: { create: vi.fn() },
    device: { findMany: vi.fn() },
    notificationLog: { findFirst: vi.fn(), create: vi.fn() },
  };
  return { default: prisma };
});

vi.mock('@/services/notificationRouter', () => ({
  sendNotification: vi.fn().mockResolvedValue({ success: true, service: 'expo' }),
  // The router's enum is a subset; we only need the shape for type positions.
  NotificationType: {
    STREAK_REMINDER: 'streak_reminder',
    STREAK_MILESTONE: 'streak_milestone',
  },
}));

// dd test-fix: emitSideEffects migrated from the raw notification router to
// the engine pipeline (sendImmediateNotification — templates, preferences,
// quiet hours, dedup logging; see streakService.ts emitSideEffects comment).
// Mock THAT sender and assert against it.
vi.mock('@/services/notifications/sender', () => ({
  sendImmediateNotification: vi.fn().mockResolvedValue({ success: true }),
}));

// ─── Imports (after mocks) ───────────────────────────────────────────────────

import prisma from '@/config/db/prisma';
import * as notificationRouter from '@/services/notificationRouter';
import * as notificationSender from '@/services/notifications/sender';
import { NotificationType, NotificationReason } from '@/notifications/constants';
import { applyStreakAdvanceOnActivity } from '@/services/streakService';
import { runStreakAtRiskSweep } from '@/services/scheduler/streakReminderService';

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Flush the fire-and-forget side-effect queue (emitSideEffects is not awaited). */
function flushSideEffects(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

const userProgressFindUnique = () => prisma.userProgress.findUnique as unknown as Mock;
const userProgressUpdateMany = () => prisma.userProgress.updateMany as unknown as Mock;
const userFindUnique = () => prisma.user.findUnique as unknown as Mock;
const userActivityEventCreate = () => prisma.userActivityEvent.create as unknown as Mock;
const sendNotification = () => notificationRouter.sendNotification as unknown as Mock;
const sendImmediate = () => notificationSender.sendImmediateNotification as unknown as Mock;

/** Build a UserProgress row with BigInt fields (matches Prisma runtime shape). */
function makeProgress(overrides: Partial<{
  id: string;
  currentStreak: number;
  maxStreak: number;
  lastActive: Date | null;
  streakFreezeCount: number;
}> = {}) {
  return {
    id: 'progress-1',
    currentStreak: BigInt(overrides.currentStreak ?? 0),
    maxStreak: BigInt(overrides.maxStreak ?? 0),
    lastActive: overrides.lastActive === undefined ? null : overrides.lastActive,
    streakFreezeCount: overrides.streakFreezeCount ?? 0,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  // Sensible defaults — individual tests override.
  userFindUnique().mockResolvedValue({ timezone: 'UTC' });
  userProgressUpdateMany().mockResolvedValue({ count: 1 });
  userActivityEventCreate().mockResolvedValue({});
  sendNotification().mockResolvedValue({ success: true, service: 'expo' });
});

// ─── applyStreakAdvanceOnActivity ────────────────────────────────────────────

describe('applyStreakAdvanceOnActivity', () => {
  it('same-day re-entry is idempotent (changed:false, no DB write)', async () => {
    const now = new Date('2026-08-12T10:00:00Z');
    userProgressFindUnique().mockResolvedValue(
      makeProgress({ currentStreak: 5, lastActive: new Date('2026-08-12T05:00:00Z') })
    );

    const { result, changed } = await applyStreakAdvanceOnActivity('u1', now);

    expect(changed).toBe(false);
    expect(result.extended).toBe(false);
    expect(userProgressUpdateMany()).not.toHaveBeenCalled();
  });

  it('extends yesterday → conditional update keyed on lastActive + notifies', async () => {
    const now = new Date('2026-08-12T10:00:00Z');
    const yesterday = new Date('2026-08-11T10:00:00Z');
    userProgressFindUnique().mockResolvedValue(
      makeProgress({ currentStreak: 2, maxStreak: 2, lastActive: yesterday })
    );

    const { result, changed } = await applyStreakAdvanceOnActivity('u1', now);
    await flushSideEffects();

    expect(changed).toBe(true);
    expect(result.newStreak).toBe(3);
    expect(result.extended).toBe(true);

    // Conditional WHERE uses both id + lastActive — the race guard.
    expect(userProgressUpdateMany()).toHaveBeenCalledWith({
      where: { id: 'progress-1', lastActive: yesterday },
      data: expect.objectContaining({
        currentStreak: BigInt(3),
        maxStreak: BigInt(3),
        lastActive: now,
        streakFreezeCount: 0,
      }),
    });
    // 3 is a milestone in the engine's STREAK_MILESTONES → milestone path
    // via the engine sender: sendImmediateNotification(reason, userId, data, opts).
    expect(sendImmediate()).toHaveBeenCalledTimes(1);
    expect(sendImmediate()).toHaveBeenCalledWith(
      NotificationReason.STREAK_MILESTONE,
      'u1',
      expect.objectContaining({ streak: 3 }),
      expect.objectContaining({ entityType: 'streak' })
    );
  });

  it('updateMany count:0 → re-reads + recomputes once (single retry)', async () => {
    const now = new Date('2026-08-12T10:00:00Z');
    const yesterday = new Date('2026-08-11T10:00:00Z');

    // First read: yesterday. Winner writes → re-read shows today (already advanced).
    const today = new Date('2026-08-12T08:00:00Z');
    userProgressFindUnique()
      .mockResolvedValueOnce(makeProgress({ currentStreak: 2, lastActive: yesterday }))
      .mockResolvedValueOnce(makeProgress({ currentStreak: 3, lastActive: today }));

    // First updateMany loses the race (count:0). Second never runs because the
    // recompute short-circuits (already active today).
    userProgressUpdateMany().mockResolvedValueOnce({ count: 0 });

    const { changed } = await applyStreakAdvanceOnActivity('u1', now);
    await flushSideEffects();

    expect(changed).toBe(false);
    expect(userProgressFindUnique()).toHaveBeenCalledTimes(2); // initial + 1 retry
    expect(userProgressUpdateMany()).toHaveBeenCalledTimes(1); // no second write
  });

  it('freeze consumption decrements streakFreezeCount (Int math, not BigInt)', async () => {
    const now = new Date('2026-08-12T10:00:00Z');
    // 3 days ago UTC → missedDays = 2; freezeCount(2) >= 2 → preserved.
    const threeDaysAgo = new Date('2026-08-09T10:00:00Z');
    userProgressFindUnique().mockResolvedValue(
      makeProgress({ currentStreak: 5, maxStreak: 5, lastActive: threeDaysAgo, streakFreezeCount: 2 })
    );

    const { result, changed } = await applyStreakAdvanceOnActivity('u1', now);
    await flushSideEffects();

    expect(changed).toBe(true);
    expect(result.freezePreserved).toBe(true);
    expect(result.freezesConsumed).toBe(2);
    expect(result.newStreak).toBe(5); // held, not incremented

    const data = userProgressUpdateMany().mock.calls[0][0].data;
    expect(data.streakFreezeCount).toBe(0); // 2 - 2, plain Int
    expect(data.streakFreezeCount).not.toEqual(BigInt(0)); // must NOT be a BigInt
  });

  it('milestone day dispatches STREAK_MILESTONE (not STREAK_EXTENDED)', async () => {
    const now = new Date('2026-08-12T10:00:00Z');
    userProgressFindUnique().mockResolvedValue(
      makeProgress({ currentStreak: 6, maxStreak: 6, lastActive: new Date('2026-08-11T10:00:00Z') })
    );

    await applyStreakAdvanceOnActivity('u1', now);
    await flushSideEffects();

    expect(sendImmediate()).toHaveBeenCalledTimes(1);
    expect(sendImmediate()).toHaveBeenCalledWith(
      NotificationReason.STREAK_MILESTONE,
      'u1',
      expect.objectContaining({ streak: 7 }),
      expect.objectContaining({ entityType: 'streak' })
    );
  });

  it('swallows errors and returns changed:false (never throws into caller)', async () => {
    userProgressFindUnique().mockRejectedValue(new Error('mongo down'));
    const res = await applyStreakAdvanceOnActivity('u1');
    expect(res.changed).toBe(false);
    expect(res.result).toBeDefined();
  });

  it('missing progress row → changed:false, no write', async () => {
    userProgressFindUnique().mockResolvedValue(null);
    const { changed } = await applyStreakAdvanceOnActivity('u1');
    expect(changed).toBe(false);
    expect(userProgressUpdateMany()).not.toHaveBeenCalled();
  });
});

// ─── runStreakAtRiskSweep ────────────────────────────────────────────────────

describe('runStreakAtRiskSweep', () => {
  const targetHour = 20; // NOTIFICATION_CONFIG.streakAtRiskLocalHour

  /** Wire the device + user candidate queries for a single user. */
  function mockCandidate(timezone: string, userId = 'u1') {
    (prisma.device.findMany as unknown as Mock).mockResolvedValue([]);
    (prisma.user.findMany as unknown as Mock)
      .mockResolvedValueOnce([{ id: userId, timezone }])
      .mockResolvedValueOnce([]);
    // Gate 1.5 — the sweep pushes via the legacy User token; user must be pushable.
    (prisma.user.findUnique as unknown as Mock).mockResolvedValue({
      expoPushToken: 'ExponentPushToken[aaa]',
      notificationsEnabled: true,
    });
    (prisma.notificationLog.findFirst as unknown as Mock).mockResolvedValue(null);
    (prisma.notificationLog.create as unknown as Mock).mockResolvedValue({});
    sendNotification().mockResolvedValue({ success: true, service: 'expo' });
  }

  it('fires only when localHour === config target (UTC 20:00 vs 21:00)', async () => {
    // 20:00 UTC with tz=UTC → local hour 20 == target → sends.
    mockCandidate('UTC');
    (prisma.userProgress.findUnique as unknown as Mock).mockResolvedValue(
      makeProgress({ currentStreak: 4, lastActive: new Date('2026-08-11T10:00:00Z') })
    );
    const fired = await runStreakAtRiskSweep(new Date('2026-08-12T20:30:00Z'));
    expect(fired.notified).toBe(1);

    // Reset + 21:00 UTC → local hour 21 != target → skip.
    vi.clearAllMocks();
    mockCandidate('UTC');
    (prisma.userProgress.findUnique as unknown as Mock).mockResolvedValue(
      makeProgress({ currentStreak: 4, lastActive: new Date('2026-08-11T10:00:00Z') })
    );
    const skipped = await runStreakAtRiskSweep(new Date('2026-08-12T21:30:00Z'));
    expect(skipped.notified).toBe(0);
    expect(sendNotification()).not.toHaveBeenCalled();
  });

  it('dedups via NotificationLog.idempotencyKey (already sent → skip)', async () => {
    mockCandidate('UTC');
    (prisma.userProgress.findUnique as unknown as Mock).mockResolvedValue(
      makeProgress({ currentStreak: 4, lastActive: new Date('2026-08-11T10:00:00Z') })
    );
    (prisma.notificationLog.findFirst as unknown as Mock).mockResolvedValue({ id: 'log-1' });

    const { notified } = await runStreakAtRiskSweep(new Date('2026-08-12T20:30:00Z'));

    expect(notified).toBe(0);
    expect(sendNotification()).not.toHaveBeenCalled();
    // The create is what would record the send — must not run on a dup.
    expect(prisma.notificationLog.create as unknown as Mock).not.toHaveBeenCalled();
  });

  it('skips users already active today (their TZ)', async () => {
    mockCandidate('UTC');
    (prisma.userProgress.findUnique as unknown as Mock).mockResolvedValue(
      makeProgress({ currentStreak: 4, lastActive: new Date('2026-08-12T05:00:00Z') }) // same UTC day
    );

    const { notified } = await runStreakAtRiskSweep(new Date('2026-08-12T20:30:00Z'));

    expect(notified).toBe(0);
    expect(sendNotification()).not.toHaveBeenCalled();
  });

  it('uses calm Learnrithm voice (no emoji spam, uses streak number)', async () => {
    mockCandidate('UTC');
    (prisma.userProgress.findUnique as unknown as Mock).mockResolvedValue(
      makeProgress({ currentStreak: 9, lastActive: new Date('2026-08-11T10:00:00Z') })
    );

    await runStreakAtRiskSweep(new Date('2026-08-12T20:30:00Z'));

    expect(sendNotification()).toHaveBeenCalledTimes(1);
    const [, , title, body, data] = sendNotification().mock.calls[0];
    expect(title).toBe('9-day streak');
    expect(body).toMatch(/9-day streak is still alive/);
    expect(body).not.toMatch(/🔥|!!!|Don't lose/i);
    expect(data).toEqual(
      expect.objectContaining({ streak: 9, reason: 'STREAK_AT_RISK' })
    );
  });
});
