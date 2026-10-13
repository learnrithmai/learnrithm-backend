/**
 * BUG-024 — Professor Jerry assignment-reminder push payload.
 *
 * The "solve your task" reminder push must carry a routable payload: the bare
 * destination path (the routing contract the mobile tap handler re-prefixes)
 * AND the typed id (`type: 'assignment'` + `assignmentId`) so the tap still
 * lands on the assignment screen even if a client build drops `destination`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/config/db/prisma', () => {
  const m = {
    assignment: {
      findMany: vi.fn(),
      update: vi.fn(),
    },
    user: { findUnique: vi.fn() },
    device: { findMany: vi.fn() },
  };
  return { default: m };
});
vi.mock('@/services/mastery/professorJerryComms', () => ({
  sendJerryReminderEmail: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/services/expoNotificationService', () => ({
  sendToDevices: vi.fn().mockResolvedValue({ results: [] }),
}));
vi.mock('node-cron', () => ({ default: { schedule: vi.fn() } }));
vi.mock('@/utils/chalkLogger', () => ({
  default: { info: vi.fn(), warning: vi.fn(), error: vi.fn(), success: vi.fn() },
}));

import prisma from '@/config/db/prisma';
import { sendToDevices } from '@/services/expoNotificationService';
import { runJerryReminders } from '@/services/scheduler/assignmentReminderJerry';

const mp = prisma as unknown as {
  assignment: {
    findMany: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
  };
  user: { findUnique: ReturnType<typeof vi.fn> };
  device: { findMany: ReturnType<typeof vi.fn> };
};
const mSend = sendToDevices as unknown as ReturnType<typeof vi.fn>;

const PENDING_ASSIGNMENT = {
  id: 'assign-1',
  userId: 'u-1',
  userEmail: 'student@example.com',
  title: 'Fractions practice',
  courseName: 'Algebra',
  dueDate: new Date(Date.now() + 86_400_000),
  reminder1DayAt: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  mp.assignment.findMany.mockResolvedValue([PENDING_ASSIGNMENT]);
  mp.assignment.update.mockResolvedValue({});
  mp.user.findUnique.mockResolvedValue({ name: 'Ada', email: 'student@example.com' });
  mp.device.findMany.mockResolvedValue([{ pushToken: 'ExponentPushToken[abc]' }]);
});

describe('runJerryReminders — push payload routing (BUG-024)', () => {
  it('sends the push with destination, type and assignmentId', async () => {
    await runJerryReminders();

    expect(mSend).toHaveBeenCalledTimes(1);
    const [, title, body, data] = mSend.mock.calls[0];
    expect(title).toBe('Professor Jerry');
    expect(typeof body).toBe('string');
    expect(data).toMatchObject({
      destination: 'assignments/assign-1',
      type: 'assignment',
      assignmentId: 'assign-1',
    });
  });

  it('marks the assignment reminded so the same push never repeats', async () => {
    await runJerryReminders();
    expect(mp.assignment.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'assign-1' },
        data: expect.objectContaining({ reminder1DayAt: expect.any(Date) }),
      })
    );
  });

  it('still marks reminded when the push fails (push never blocks the reminder)', async () => {
    mSend.mockRejectedValueOnce(new Error('expo down'));
    const stats = await runJerryReminders();
    expect(stats.errors).toBe(0);
    expect(stats.reminded).toBe(1);
    expect(mp.assignment.update).toHaveBeenCalled();
  });
});
