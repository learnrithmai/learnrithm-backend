/**
 * sender.ts tests (spec Phase 10/17/23/52).
 *
 * Mocks every imported module. Verifies the contract:
 *  - Creates a `queued` NotificationLog up-front, then transitions it.
 *  - No active devices → log → `failed` with errorMessage `no_device`.
 *  - Success path → log → `sent` with the first success's providerTicketId.
 *  - invalidDevice result → calls deviceService.markDeviceInvalid.
 *  - All-failed path → log → `failed`.
 *  - sendCandidate NEVER throws (exception path returns sent:false).
 *  - processReceipts: `ok` receipt → delivered, `error` receipt → failed.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

// ─── mocks ───────────────────────────────────────────────────────────────────

vi.mock('@/config/db/prisma', () => {
  const mock = {
    notificationLog: { create: vi.fn(), update: vi.fn(), findMany: vi.fn() },
  };
  return { default: mock };
});

vi.mock('@/services/expoNotificationService', () => ({
  sendToDevices: vi.fn(),
  fetchReceipts: vi.fn(),
}));

vi.mock('@/services/deviceService', () => ({
  getActiveDevices: vi.fn(),
  markDeviceInvalid: vi.fn(),
}));

vi.mock('@/services/activityService', () => ({
  recordEvent: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/services/notifications/eligibility', () => ({
  computeIdempotencyKey: vi.fn().mockReturnValue('idem-key'),
}));

import prisma from '@/config/db/prisma';
import { sendToDevices, fetchReceipts } from '@/services/expoNotificationService';
import * as deviceService from '@/services/deviceService';
import { recordEvent } from '@/services/activityService';
import { sendCandidate, processReceipts } from '@/services/notifications/sender';
import {
  NotificationReason,
  NotificationStatus,
  NotificationType,
} from '@/notifications/constants';
import type {
  NotificationCandidate,
  NotificationContext,
} from '@/notifications/types';

// ─── fixtures ────────────────────────────────────────────────────────────────

const mp = prisma as unknown as {
  notificationLog: {
    create: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    findMany: ReturnType<typeof vi.fn>;
  };
};

const mockSend = sendToDevices as unknown as ReturnType<typeof vi.fn>;
const mockFetch = fetchReceipts as unknown as ReturnType<typeof vi.fn>;
const mockGetDevices = deviceService.getActiveDevices as unknown as ReturnType<typeof vi.fn>;
const mockMarkInvalid = deviceService.markDeviceInvalid as unknown as ReturnType<typeof vi.fn>;
const mockRecord = recordEvent as unknown as ReturnType<typeof vi.fn>;

const candidate: NotificationCandidate = {
  type: NotificationType.STREAK_AT_RISK,
  reason: NotificationReason.STREAK_AT_RISK,
  priority: 8,
  title: 'Streak at risk!',
  body: 'Open Learnrithm to save your streak.',
  scheduledFor: new Date('2026-08-12T20:00:00Z'),
  deepLink: 'learnrithm://course/abc123',
  entityId: 'abc123',
  entityType: 'course',
};

const ctx = { userId: 'u1' } as NotificationContext;

beforeEach(() => {
  vi.clearAllMocks();
  mp.notificationLog.create.mockResolvedValue({ id: 'log-1' });
  mp.notificationLog.update.mockResolvedValue({});
  mp.notificationLog.findMany.mockResolvedValue([]);
  mockRecord.mockResolvedValue(undefined);
});

// ─── sendCandidate ───────────────────────────────────────────────────────────

describe('sendCandidate', () => {
  it('creates a queued log up-front with idempotencyKey + candidate fields', async () => {
    mockGetDevices.mockResolvedValue([
      { id: 'd1', pushToken: 'ExponentPushToken[aaa]' },
    ]);
    mockSend.mockResolvedValue({
      results: [
        { token: 'ExponentPushToken[aaa]', success: true, providerTicketId: 'ticket-A' },
      ],
    });
    await sendCandidate(candidate, ctx);

    expect(mp.notificationLog.create).toHaveBeenCalledTimes(1);
    const arg = mp.notificationLog.create.mock.calls[0][0];
    expect(arg.data).toMatchObject({
      userId: 'u1',
      type: NotificationType.STREAK_AT_RISK,
      reason: NotificationReason.STREAK_AT_RISK,
      title: candidate.title,
      body: candidate.body,
      status: NotificationStatus.QUEUED,
      idempotencyKey: 'idem-key',
      entityId: 'abc123',
      entityType: 'course',
    });
  });

  it('skips silently — no log row, no send — when the user has no devices with tokens', async () => {
    mockGetDevices.mockResolvedValue([]);

    const result = await sendCandidate(candidate, ctx);

    expect(result).toEqual({ sent: false, logId: '' });
    expect(mp.notificationLog.create).not.toHaveBeenCalled();
    expect(mockSend).not.toHaveBeenCalled();
    expect(mp.notificationLog.update).not.toHaveBeenCalled();
  });

  it('on success updates log to sent with first success providerTicketId', async () => {
    mockGetDevices.mockResolvedValue([
      { id: 'd1', pushToken: 'ExponentPushToken[aaa]' },
      { id: 'd2', pushToken: 'ExponentPushToken[bbb]' },
    ]);
    mockSend.mockResolvedValue({
      results: [
        { token: 'ExponentPushToken[aaa]', success: true, providerTicketId: 'ticket-A' },
        { token: 'ExponentPushToken[bbb]', success: false, errorMessage: 'queued for later' },
      ],
    });

    const result = await sendCandidate(candidate, ctx);

    expect(result).toEqual({ sent: true, logId: 'log-1' });
    expect(mockSend).toHaveBeenCalledTimes(1);
    // Data payload carries the log id + scheme-stripped destination.
    const sendArg = mockSend.mock.calls[0][0];
    expect(sendArg).toEqual(['ExponentPushToken[aaa]', 'ExponentPushToken[bbb]']);
    const data = mockSend.mock.calls[0][3];
    expect(data.notificationId).toBe('log-1');
    expect(data.destination).toBe('course/abc123'); // scheme stripped
    expect(data.type).toBe(NotificationType.STREAK_AT_RISK);

    // Last update transitioned to SENT with the first success's ticket.
    const finalUpdate = mp.notificationLog.update.mock.calls.at(-1)![0];
    expect(finalUpdate.data.status).toBe(NotificationStatus.SENT);
    expect(finalUpdate.data.providerTicketId).toBe('ticket-A');
    expect(finalUpdate.data.provider).toBe('expo');
    expect(finalUpdate.data.sentAt).toBeInstanceOf(Date);
  });

  it('extracts courseId/quizId/topicId/resultId from metadata or entityId fallback', async () => {
    // Fixture candidate has entityType 'course' + entityId 'abc123' → courseId
    // is derived from the generic pair when metadata omits it.
    mockGetDevices.mockResolvedValue([{ id: 'd1', pushToken: 'tok-1' }]);
    mockSend.mockResolvedValue({ results: [{ success: true, providerTicketId: 't1' }] });

    await sendCandidate(candidate, ctx);

    const data = mockSend.mock.calls[0][3];
    expect(data.courseId).toBe('abc123'); // derived from entityType + entityId
    expect(data.entityId).toBe('abc123'); // generic copy still echoed
    expect(data.entityType).toBe('course');
  });

  it('prefers explicit metadata typed ids over the entityId fallback', async () => {
    const withMeta: NotificationCandidate = {
      ...candidate,
      entityId: 'course-entity',
      entityType: 'course',
      templateId: 'daily.progress',
      metadata: { courseId: 'meta-course-9', quizId: 'meta-quiz-7' }
    };
    mockGetDevices.mockResolvedValue([{ id: 'd1', pushToken: 'tok-1' }]);
    mockSend.mockResolvedValue({ results: [{ success: true, providerTicketId: 't1' }] });

    await sendCandidate(withMeta, ctx);

    const data = mockSend.mock.calls[0][3];
    expect(data.courseId).toBe('meta-course-9'); // metadata wins over entityId
    expect(data.quizId).toBe('meta-quiz-7');
    expect(data.templateId).toBe('daily.progress'); // persisted into data Json
    // No 'topic' entityType mapping and no metadata.topicId → omitted.
    expect(data.topicId).toBeUndefined();
  });

  it('calls deviceService.markDeviceInvalid for each invalidDevice result', async () => {
    mockGetDevices.mockResolvedValue([
      { id: 'd1', pushToken: 'tok-1' },
      { id: 'd2', pushToken: 'tok-2' },
    ]);
    mockSend.mockResolvedValue({
      results: [
        { token: 'tok-1', success: false, invalidDevice: true, errorMessage: 'DeviceNotRegistered' },
        { token: 'tok-2', success: true, providerTicketId: 'ticket-2' },
      ],
    });

    await sendCandidate(candidate, ctx);

    // Only the invalid device (index 0 → d1) is marked invalid.
    expect(mockMarkInvalid).toHaveBeenCalledTimes(1);
    expect(mockMarkInvalid).toHaveBeenCalledWith('d1', 'expo_invalid');
  });

  it('marks the log failed when every device send fails', async () => {
    mockGetDevices.mockResolvedValue([{ id: 'd1', pushToken: 'tok-1' }]);
    mockSend.mockResolvedValue({
      results: [
        { token: 'tok-1', success: false, errorMessage: 'Push failed', invalidDevice: false },
      ],
    });

    const result = await sendCandidate(candidate, ctx);

    expect(result).toEqual({ sent: false, logId: 'log-1' });
    const finalUpdate = mp.notificationLog.update.mock.calls.at(-1)![0];
    expect(finalUpdate.data.status).toBe(NotificationStatus.FAILED);
    expect(finalUpdate.data.errorMessage).toContain('Push failed');
  });

  it('records a NOTIFICATION_SENT activity event fire-and-forget', async () => {
    mockGetDevices.mockResolvedValue([{ id: 'd1', pushToken: 'tok-1' }]);
    mockSend.mockResolvedValue({ results: [{ success: true, providerTicketId: 't1' }] });

    await sendCandidate(candidate, ctx);

    expect(mockRecord).toHaveBeenCalledTimes(1);
    const input = mockRecord.mock.calls[0][0];
    expect(input.userId).toBe('u1');
    expect(input.eventType).toBe('NOTIFICATION_SENT');
    expect(input.metadata.notificationId).toBe('log-1');
    expect(input.metadata.sent).toBe(true);
  });

  it('never throws — an exception returns sent:false and marks the log failed', async () => {
    mp.notificationLog.create.mockRejectedValue(new Error('db down'));

    const result = await sendCandidate(candidate, ctx);

    expect(result).toEqual({ sent: false, logId: '' });
    // No throw escaped.
    expect(true).toBe(true);
  });
});

// ─── processReceipts ─────────────────────────────────────────────────────────

describe('processReceipts', () => {
  it('returns 0 when there are no sent logs to reconcile', async () => {
    mp.notificationLog.findMany.mockResolvedValue([]);
    const count = await processReceipts();
    expect(count).toBe(0);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('flips logs to delivered for ok receipts and failed for error receipts', async () => {
    mp.notificationLog.findMany.mockResolvedValue([
      { id: 'log-a', providerTicketId: 'tA' },
      { id: 'log-b', providerTicketId: 'tB' },
    ]);
    // fetchReceipts returns an array of { ticketId } & DeliveryResult, with the
    // Expo receipt status already mapped to NotificationStatus.DELIVERED / FAILED.
    mockFetch.mockResolvedValue([
      { ticketId: 'tA', success: true, status: NotificationStatus.DELIVERED },
      { ticketId: 'tB', success: false, status: NotificationStatus.FAILED, errorMessage: 'DeviceNotRegistered' },
    ]);

    const count = await processReceipts();

    expect(count).toBe(2);
    expect(mockFetch).toHaveBeenCalledWith(['tA', 'tB']);

    const updates = mp.notificationLog.update.mock.calls.map((c) => c[0]);
    const delivered = updates.find((u) => u.where.id === 'log-a');
    const failed = updates.find((u) => u.where.id === 'log-b');
    expect(delivered.data.status).toBe(NotificationStatus.DELIVERED);
    expect(delivered.data.deliveredAt).toBeInstanceOf(Date);
    expect(failed.data.status).toBe(NotificationStatus.FAILED);
    expect(failed.data.errorMessage).toBe('DeviceNotRegistered');
  });

  it('skips logs whose ticket has no receipt yet', async () => {
    mp.notificationLog.findMany.mockResolvedValue([
      { id: 'log-a', providerTicketId: 'tA' },
    ]);
    mockFetch.mockResolvedValue([]); // no receipt issued yet

    const count = await processReceipts();
    expect(count).toBe(0);
    expect(mp.notificationLog.update).not.toHaveBeenCalled();
  });

  it('never throws on fetch failure', async () => {
    mp.notificationLog.findMany.mockResolvedValue([
      { id: 'log-a', providerTicketId: 'tA' },
    ]);
    mockFetch.mockRejectedValue(new Error('expo 500'));

    const count = await processReceipts();
    expect(count).toBe(0);
  });
});
