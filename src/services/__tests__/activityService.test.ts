/**
 * activityService tests.
 *
 * Mocks prisma (default export) and asserts the contract:
 *  - recordEvent is fire-and-forget safe (swallows prisma errors, validates userId).
 *  - preferredLearningHour computes the MODE of local-hour across TZs.
 *  - lastLearningAt falls back to UserProgress.lastActive.
 *  - countNotificationsToday filters by the user's local day.
 *  - recentEventTypes returns distinct, recent-first types.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/config/db/prisma', () => {
  const mock = {
    userActivityEvent: { create: vi.fn(), findFirst: vi.fn(), findMany: vi.fn() },
    notificationLog: { findMany: vi.fn() },
    user: { findUnique: vi.fn() },
    userProgress: { findUnique: vi.fn() },
  };
  return { default: mock };
});

import prisma from '@/config/db/prisma';
import {
  countNotificationsToday,
  lastLearningAt,
  preferredLearningHour,
  recordEvent,
  recentEventTypes,
} from '@/services/activityService';

const mp = prisma as unknown as {
  userActivityEvent: { create: ReturnType<typeof vi.fn>; findFirst: ReturnType<typeof vi.fn>; findMany: ReturnType<typeof vi.fn> };
  notificationLog: { findMany: ReturnType<typeof vi.fn> };
  user: { findUnique: ReturnType<typeof vi.fn> };
  userProgress: { findUnique: ReturnType<typeof vi.fn> };
};

beforeEach(() => {
  vi.clearAllMocks();
});

// ─── recordEvent ─────────────────────────────────────────────────────────────

describe('recordEvent', () => {
  it('writes a UserActivityEvent row with sane defaults', async () => {
    mp.userActivityEvent.create.mockResolvedValue({});
    await recordEvent({
      userId: 'u1',
      eventType: 'COURSE_STARTED',
      entityId: 'c1',
      entityType: 'course',
    });
    expect(mp.userActivityEvent.create).toHaveBeenCalledTimes(1);
    const arg = mp.userActivityEvent.create.mock.calls[0][0];
    expect(arg.data).toMatchObject({
      userId: 'u1',
      eventType: 'COURSE_STARTED',
      entityId: 'c1',
      entityType: 'course',
    });
    expect(arg.data.occurredAt).toBeInstanceOf(Date);
  });

  it('coerces eventType to string and defaults nullish entity fields', async () => {
    mp.userActivityEvent.create.mockResolvedValue({});
    await recordEvent({ userId: 'u1', eventType: 42 as unknown as string });
    const arg = mp.userActivityEvent.create.mock.calls[0][0];
    expect(arg.data.eventType).toBe('42');
    expect(arg.data.entityId).toBeNull();
    expect(arg.data.entityType).toBeNull();
  });

  it('SWALLOWS prisma errors (fire-and-forget contract)', async () => {
    mp.userActivityEvent.create.mockRejectedValue(new Error('db down'));
    await expect(
      recordEvent({ userId: 'u1', eventType: 'QUIZ_COMPLETED' })
    ).resolves.toBeUndefined();
    expect(mp.userActivityEvent.create).toHaveBeenCalledTimes(1);
  });

  it('rejects empty userId without throwing or writing', async () => {
    await expect(
      recordEvent({ userId: '   ', eventType: 'X' })
    ).resolves.toBeUndefined();
    expect(mp.userActivityEvent.create).not.toHaveBeenCalled();
  });

  it('rejects nullish input without throwing', async () => {
    await expect(recordEvent(null as unknown as never)).resolves.toBeUndefined();
    expect(mp.userActivityEvent.create).not.toHaveBeenCalled();
  });
});

// ─── preferredLearningHour ───────────────────────────────────────────────────

describe('preferredLearningHour', () => {
  it('returns the modal local hour across learning events (TZ-aware)', async () => {
    // Asia/Kolkata = UTC+5:30. 16:00Z → 21:30 IST → hour 21.
    mp.user.findUnique.mockResolvedValue({ timezone: 'Asia/Kolkata' });
    const base = new Date('2026-01-15T16:00:00Z').getTime();
    mp.userActivityEvent.findMany.mockResolvedValue([
      { occurredAt: new Date(base) },                       // IST 21:30 → hour 21
      { occurredAt: new Date(base + 86_400_000) },          // next day, 21:30 IST → 21
      { occurredAt: new Date(base + 2 * 86_400_000) },      // 21:30 IST → 21
      { occurredAt: new Date('2026-01-15T10:00:00Z') },     // 15:30 IST → hour 15
    ]);
    expect(await preferredLearningHour('u1')).toBe(21); // 3 vs 1
  });

  it('returns null when fewer than 3 learning events (insufficient signal)', async () => {
    mp.user.findUnique.mockResolvedValue({ timezone: 'UTC' });
    mp.userActivityEvent.findMany.mockResolvedValue([
      { occurredAt: new Date('2026-01-15T10:00:00Z') },
    ]);
    expect(await preferredLearningHour('u1')).toBeNull();
  });

  it('breaks ties deterministically by earliest hour', async () => {
    mp.user.findUnique.mockResolvedValue({ timezone: 'UTC' });
    // 09:00Z and 11:00Z each appear twice → tie → earliest (9) wins.
    mp.userActivityEvent.findMany.mockResolvedValue([
      { occurredAt: new Date('2026-01-15T11:00:00Z') },
      { occurredAt: new Date('2026-01-15T11:00:00Z') },
      { occurredAt: new Date('2026-01-15T09:00:00Z') },
      { occurredAt: new Date('2026-01-15T09:00:00Z') },
    ]);
    expect(await preferredLearningHour('u1')).toBe(9);
  });

  it('skips the User lookup when tz is provided', async () => {
    mp.userActivityEvent.findMany.mockResolvedValue([
      { occurredAt: new Date('2026-01-15T10:00:00Z') },
      { occurredAt: new Date('2026-01-15T10:00:00Z') },
      { occurredAt: new Date('2026-01-15T10:00:00Z') },
    ]);
    await preferredLearningHour('u1', 'UTC');
    expect(mp.user.findUnique).not.toHaveBeenCalled();
  });
});

// ─── lastLearningAt ──────────────────────────────────────────────────────────

describe('lastLearningAt', () => {
  it('returns the newer of (last learning event, UserProgress.lastActive)', async () => {
    const eventDate = new Date('2026-01-10T00:00:00Z');
    const progressDate = new Date('2026-01-12T00:00:00Z');
    mp.userActivityEvent.findFirst.mockResolvedValue({ occurredAt: eventDate });
    mp.userProgress.findUnique.mockResolvedValue({ lastActive: progressDate });
    expect((await lastLearningAt('u1'))?.getTime()).toBe(progressDate.getTime());
  });

  it('prefers the learning event when it is newer', async () => {
    const eventDate = new Date('2026-01-20T00:00:00Z');
    const progressDate = new Date('2026-01-12T00:00:00Z');
    mp.userActivityEvent.findFirst.mockResolvedValue({ occurredAt: eventDate });
    mp.userProgress.findUnique.mockResolvedValue({ lastActive: progressDate });
    expect((await lastLearningAt('u1'))?.getTime()).toBe(eventDate.getTime());
  });

  it('falls back to UserProgress.lastActive when no learning event exists', async () => {
    const progressDate = new Date('2026-01-12T00:00:00Z');
    mp.userActivityEvent.findFirst.mockResolvedValue(null);
    mp.userProgress.findUnique.mockResolvedValue({ lastActive: progressDate });
    expect((await lastLearningAt('u1'))?.getTime()).toBe(progressDate.getTime());
  });

  it('returns null when neither exists', async () => {
    mp.userActivityEvent.findFirst.mockResolvedValue(null);
    mp.userProgress.findUnique.mockResolvedValue(null);
    expect(await lastLearningAt('u1')).toBeNull();
  });
});

// ─── countNotificationsToday ─────────────────────────────────────────────────

describe('countNotificationsToday', () => {
  it('counts delivered rows whose local day matches localDate (UTC)', async () => {
    mp.user.findUnique.mockResolvedValue({ timezone: 'UTC' });
    mp.notificationLog.findMany.mockResolvedValue([
      { createdAt: new Date('2026-01-15T10:00:00Z') }, // match
      { createdAt: new Date('2026-01-15T23:59:00Z') }, // match
      { createdAt: new Date('2026-01-14T23:00:00Z') }, // different UTC day
    ]);
    expect(await countNotificationsToday('u1', '2026-01-15')).toBe(2);
  });

  it('respects the user timezone when filtering (America/New_York)', async () => {
    // EST in January = UTC-5. A 03:00Z event on 2026-01-15 is still 2026-01-14 EST.
    mp.user.findUnique.mockResolvedValue({ timezone: 'America/New_York' });
    mp.notificationLog.findMany.mockResolvedValue([
      { createdAt: new Date('2026-01-15T03:00:00Z') }, // 2026-01-14 22:00 EST → excluded
      { createdAt: new Date('2026-01-15T13:00:00Z') }, // 2026-01-15 08:00 EST → included
    ]);
    expect(await countNotificationsToday('u1', '2026-01-15')).toBe(1);
  });

  it('returns 0 on invalid localDate without throwing', async () => {
    mp.user.findUnique.mockResolvedValue({ timezone: 'UTC' });
    expect(await countNotificationsToday('u1', 'not-a-date')).toBe(0);
    expect(mp.notificationLog.findMany).not.toHaveBeenCalled();
  });

  it('skips the User lookup when tz is provided', async () => {
    mp.notificationLog.findMany.mockResolvedValue([]);
    await countNotificationsToday('u1', '2026-01-15', 'UTC');
    expect(mp.user.findUnique).not.toHaveBeenCalled();
  });
});

// ─── recentEventTypes ────────────────────────────────────────────────────────

describe('recentEventTypes', () => {
  it('returns distinct types ordered by most-recent occurrence', async () => {
    mp.userActivityEvent.findMany.mockResolvedValue([
      { eventType: 'QUIZ_COMPLETED', occurredAt: new Date() },
      { eventType: 'COURSE_LESSON_COMPLETED', occurredAt: new Date() },
      { eventType: 'QUIZ_COMPLETED', occurredAt: new Date() }, // dup, dropped
      { eventType: 'AI_TEACHER_USED', occurredAt: new Date() },
    ]);
    expect(await recentEventTypes('u1', new Date(0))).toEqual([
      'QUIZ_COMPLETED',
      'COURSE_LESSON_COMPLETED',
      'AI_TEACHER_USED',
    ]);
  });

  it('returns [] when the query throws (defensive default)', async () => {
    mp.userActivityEvent.findMany.mockRejectedValue(new Error('boom'));
    expect(await recentEventTypes('u1', new Date(0))).toEqual([]);
  });
});
