/**
 * sender.processReceipts INTEGRATION tests (spec Phase 23).
 *
 * Drives the REAL `processReceipts` end-to-end. The only mocked boundaries are
 * the DB client (`prisma.notificationLog`) and the Expo receipt fetcher
 * (`fetchReceipts`), plus the sender's other leaf collaborators
 * (`deviceService`, `activityService`) to keep the test hermetic. `sendToDevices`
 * is mocked because it is imported by the same module even though
 * processReceipts never invokes it.
 *
 * Contract under test:
 *  - Pulls SENT logs with providerTicketId set, sentAt within 10 min,
 *    deliveredAt null, capped at receiptBatchSize.
 *  - fetchReceipts receives the unique ticket ids; returns
 *    `Array<{ ticketId } & DeliveryResult>` (status already normalized to
 *    NotificationStatus.DELIVERED / FAILED).
 *  - ok receipt → log flipped to DELIVERED (deliveredAt set, providerReceipt
 *    stored). error receipt → log flipped to FAILED (errorMessage stored).
 *  - DeviceNotRegistered receipt surfaces as FAILED on the LOG — receipt
 *    processing does NOT prune the device row (that's the sender's send-time
 *    job via `pruneInvalidDevices`). asserted here so the boundary stays clean.
 *  - No pending logs → fetchReceipts not called, returns 0.
 *  - fetchReceipts returns [] (Expo hasn't issued yet) → no updates, returns 0.
 *  - Logs older than 10 min are not reprocessed (asserted via the findMany
 *    `where.sentAt.gte` window).
 *  - Never throws — a fetchReceipts rejection is caught and yields 0.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

// ─── mocks (external boundaries only) ────────────────────────────────────────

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

import prisma from '@/config/db/prisma';
import { fetchReceipts } from '@/services/expoNotificationService';
import * as deviceService from '@/services/deviceService';
import { processReceipts } from '@/services/notifications/sender';
import { NOTIFICATION_CONFIG, NotificationStatus } from '@/notifications/constants';
import type { DeliveryResult } from '@/notifications/types';

// ─── fixtures ────────────────────────────────────────────────────────────────

const mp = prisma as unknown as {
  notificationLog: {
    create: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    findMany: ReturnType<typeof vi.fn>;
  };
};
const mockFetch = fetchReceipts as unknown as ReturnType<typeof vi.fn>;
const mockMarkInvalid = deviceService.markDeviceInvalid as unknown as ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
  mp.notificationLog.findMany.mockResolvedValue([]);
  mp.notificationLog.update.mockResolvedValue({});
  mockFetch.mockResolvedValue([]);
});

/** Build a `{ ticketId } & DeliveryResult` like the real Expo receipt mapper. */
function receipt(
  ticketId: string,
  overrides: Partial<DeliveryResult> & { status: NotificationStatus }
): { ticketId: string } & DeliveryResult {
  return {
    success: overrides.status === NotificationStatus.DELIVERED,
    ticketId,
    ...overrides,
  };
}

// ─── processReceipts ─────────────────────────────────────────────────────────

describe('processReceipts — Expo push receipt reconciliation (Phase 23)', () => {
  it('flips ok → DELIVERED and error → FAILED with receipt body + errorMessage', async () => {
    mp.notificationLog.findMany.mockResolvedValue([
      { id: 'log-a', providerTicketId: 'tA' },
      { id: 'log-b', providerTicketId: 'tB' },
    ]);
    mockFetch.mockResolvedValue([
      receipt('tA', { status: NotificationStatus.DELIVERED, providerTicketId: 'tA' }),
      receipt('tB', {
        status: NotificationStatus.FAILED,
        errorMessage: 'MessageRateExceeded',
      }),
    ]);

    const count = await processReceipts();

    expect(count).toBe(2);
    // fetchReceipts receives the unique ticket ids in insertion order.
    expect(mockFetch).toHaveBeenCalledWith(['tA', 'tB']);

    const updates = mp.notificationLog.update.mock.calls.map((c) => c[0]);
    expect(updates).toHaveLength(2);

    const delivered = updates.find((u) => u.where.id === 'log-a')!;
    expect(delivered.data.status).toBe(NotificationStatus.DELIVERED);
    expect(delivered.data.deliveredAt).toBeInstanceOf(Date);
    // The full receipt body is stored for forensics.
    expect(delivered.data.providerReceipt).toMatchObject({
      ticketId: 'tA',
      status: NotificationStatus.DELIVERED,
    });

    const failed = updates.find((u) => u.where.id === 'log-b')!;
    expect(failed.data.status).toBe(NotificationStatus.FAILED);
    expect(failed.data.errorMessage).toBe('MessageRateExceeded');
    expect(failed.data.providerReceipt).toMatchObject({
      ticketId: 'tB',
      status: NotificationStatus.FAILED,
    });
  });

  it('DeviceNotRegistered receipt marks the log FAILED but does NOT prune the device row', async () => {
    // A DeviceNotRegistered outcome arrives via the receipt channel. Per spec,
    // receipt processing only updates the LOG; device-row pruning is owned by
    // the send-time path (`pruneInvalidDevices` after sendToDevices). Receipts
    // must not double-prune — that boundary is asserted here.
    mp.notificationLog.findMany.mockResolvedValue([
      { id: 'log-d', providerTicketId: 'tD' },
    ]);
    mockFetch.mockResolvedValue([
      receipt('tD', {
        status: NotificationStatus.FAILED,
        errorMessage: 'DeviceNotRegistered',
        invalidDevice: true,
      }),
    ]);

    const count = await processReceipts();

    expect(count).toBe(1);
    const updateArg = mp.notificationLog.update.mock.calls[0][0];
    expect(updateArg.where.id).toBe('log-d');
    expect(updateArg.data.status).toBe(NotificationStatus.FAILED);
    expect(updateArg.data.errorMessage).toBe('DeviceNotRegistered');
    // Critical boundary: receipts never touch the device table.
    expect(mockMarkInvalid).not.toHaveBeenCalled();
  });

  it('returns 0 and skips fetchReceipts when no pending logs exist', async () => {
    mp.notificationLog.findMany.mockResolvedValue([]);

    const count = await processReceipts();

    expect(count).toBe(0);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mp.notificationLog.update).not.toHaveBeenCalled();
  });

  it('returns 0 when Expo has not issued receipts yet (fetchReceipts → [])', async () => {
    // Tickets were created <10 min ago, but Expo hasn't produced a receipt for
    // them yet — processReceipts must leave the log in SENT and try again next
    // tick, never flipping it prematurely.
    mp.notificationLog.findMany.mockResolvedValue([
      { id: 'log-a', providerTicketId: 'tA' },
    ]);
    mockFetch.mockResolvedValue([]);

    const count = await processReceipts();

    expect(count).toBe(0);
    expect(mp.notificationLog.update).not.toHaveBeenCalled();
  });

  it('only reconciles SENT logs sent within the last 10 minutes (sentAt window)', async () => {
    // Empty result so we can purely inspect the findMany query shape.
    mp.notificationLog.findMany.mockResolvedValue([]);

    await processReceipts();

    const where = mp.notificationLog.findMany.mock.calls[0][0].where;

    // Status + ticket-presence + not-yet-delivered guards.
    expect(where.status).toBe(NotificationStatus.SENT);
    expect(where.providerTicketId).toEqual({ not: null });
    expect(where.deliveredAt).toBeNull();

    // 10-minute reconciliation window — old SENT logs (already past Expo's
    // receipt issuance window) are not reprocessed.
    expect(where.sentAt).toBeDefined();
    expect(where.sentAt.gte).toBeInstanceOf(Date);
    const cutoff = where.sentAt.gte as Date;
    const tenMinMs = 10 * 60 * 1000;
    const drift = Math.abs(cutoff.getTime() - (Date.now() - tenMinMs));
    expect(drift).toBeLessThan(2000); // allow test scheduling jitter

    // Capped at the configured batch size.
    expect(mp.notificationLog.findMany.mock.calls[0][0].take).toBe(
      NOTIFICATION_CONFIG.receiptBatchSize
    );
    // Only the columns the reconciler needs.
    expect(mp.notificationLog.findMany.mock.calls[0][0].select).toEqual({
      id: true,
      providerTicketId: true,
    });
  });

  it('skips tickets that have no matching log (defensive — should not happen)', async () => {
    // fetchReceipts returns a receipt for a ticket we don't have a pending log
    // for. The reconciler iterates over its OWN log list, so stray receipts
    // are silently dropped (no spurious update).
    mp.notificationLog.findMany.mockResolvedValue([
      { id: 'log-a', providerTicketId: 'tA' },
    ]);
    mockFetch.mockResolvedValue([
      receipt('tA', { status: NotificationStatus.DELIVERED }),
      receipt('tZ', { status: NotificationStatus.DELIVERED }), // orphan
    ]);

    const count = await processReceipts();

    expect(count).toBe(1); // only log-a was processed
    expect(mp.notificationLog.update).toHaveBeenCalledTimes(1);
    expect(mp.notificationLog.update.mock.calls[0][0].where.id).toBe('log-a');
  });

  it('never throws — fetchReceipts rejection yields 0 (logged, swallowed)', async () => {
    mp.notificationLog.findMany.mockResolvedValue([
      { id: 'log-a', providerTicketId: 'tA' },
    ]);
    mockFetch.mockRejectedValue(new Error('expo 500'));

    const count = await processReceipts();

    expect(count).toBe(0);
    expect(mp.notificationLog.update).not.toHaveBeenCalled();
  });

  it('never throws — findMany rejection yields 0 (logged, swallowed)', async () => {
    mp.notificationLog.findMany.mockRejectedValue(new Error('mongo unavailable'));

    await expect(processReceipts()).resolves.toBe(0);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('survives a single log update failure — other logs still reconciled', async () => {
    // One update rejects (e.g. transient write error). The .catch() on each
    // update isolates the failure; the counter still reflects the attempt and
    // the other log is updated.
    mp.notificationLog.findMany.mockResolvedValue([
      { id: 'log-a', providerTicketId: 'tA' },
      { id: 'log-b', providerTicketId: 'tB' },
    ]);
    mockFetch.mockResolvedValue([
      receipt('tA', { status: NotificationStatus.DELIVERED }),
      receipt('tB', { status: NotificationStatus.DELIVERED }),
    ]);
    mp.notificationLog.update
      .mockRejectedValueOnce(new Error('write fail for log-a'))
      .mockResolvedValueOnce({});

    const count = await processReceipts();

    // Both were attempted (the failed one is caught, not rethrown).
    expect(count).toBe(2);
    expect(mp.notificationLog.update).toHaveBeenCalledTimes(2);
  });
});
