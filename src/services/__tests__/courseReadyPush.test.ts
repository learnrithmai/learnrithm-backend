/**
 * COURSE_READY push: sent through notificationRouter with
 * { type: "course", courseId }, skipped while the app polled within ~20s.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/services/notificationRouter', () => ({
  sendNotification: vi.fn().mockResolvedValue({ success: true, service: 'expo' }),
  NotificationType: { COURSE_READY: 'course_ready' },
}));

import { sendNotification } from '@/services/notificationRouter';
import { notifyCourseGenerated } from '@/services/oneSignalService';
import {
  markUserPolled,
  __resetPollPresenceForTests,
  USER_POLL_PRESENCE_MS,
  wasUserRecentlyPolling,
} from '@/services/jobs/pollPresence';

const send = sendNotification as unknown as ReturnType<typeof vi.fn>;

beforeEach(() => {
  send.mockClear();
  __resetPollPresenceForTests();
});

describe('notifyCourseGenerated', () => {
  it('sends COURSE_READY with type:"course" + courseId', async () => {
    const r = await notifyCourseGenerated('u1', 'c1', 'Organic Chemistry');
    expect(r.sent).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    const [type, userId, title, body, data] = send.mock.calls[0];
    expect(type).toBe('course_ready');
    expect(userId).toBe('u1');
    expect(title).toMatch(/course is ready/i);
    expect(body).toMatch(/Organic Chemistry/);
    expect(data).toEqual({ type: 'course', courseId: 'c1' });
  });

  it('is skipped when the learner polled a job in the last 20s', async () => {
    markUserPolled('u1');
    const r = await notifyCourseGenerated('u1', 'c1', 'Organic Chemistry');
    expect(r).toEqual({ sent: false, skipped: 'on_screen' });
    expect(send).not.toHaveBeenCalled();
  });

  it('poll presence expires after the window', () => {
    markUserPolled('u2', 1_000);
    expect(wasUserRecentlyPolling('u2', 1_000 + USER_POLL_PRESENCE_MS - 1)).toBe(true);
    expect(wasUserRecentlyPolling('u2', 1_000 + USER_POLL_PRESENCE_MS)).toBe(false);
  });
});
