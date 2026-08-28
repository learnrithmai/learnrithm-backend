/**
 * scheduler.ts INTEGRATION tests (spec Phase 17/40/44).
 *
 * Drives the REAL `runEngineTick` end-to-end, mocking only the leaf boundaries
 * the scheduler touches (`prisma`, `runEngineBatch`, and the sender's transitive
 * imports `expoNotificationService` / `deviceService` / `activityService`).
 *
 * The contract under test is the candidate-selection pipeline itself:
 *  - device findMany (distinct userId, isActive) → user findMany filter
 *    (notificationsEnabled, timezone set, not archived) → runEngineBatch.
 *  - Pagination respected on both queries (`take: schedulerBatchSize`).
 *  - Empty candidate set → runEngineBatch NOT called.
 *  - Best-effort: prisma rejection is swallowed (resolves, never throws).
 *
 * NOTE on in-flight guard + idempotency:
 *  - The `engineTickInFlight` latch is module-private and only meaningful under
 *    node-cron re-entrancy; we don't drive cron here (initNotificationEngineScheduler
 *    is intentionally never called — it would register real cron jobs), so the
 *    guard is exercised only indirectly via the best-effort test below.
 *  - Double-tick dedup is owned by the engine's `idempotencyKey` (computed in
 *    eligibility.ts from candidate + ctx.localDate); a same-local-day replay
 *    produces the same key and the `alreadySentToday` filter drops it. That is
 *    covered by engine.test.ts — we do NOT re-test it here.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

// ─── mocks (external boundaries only) ────────────────────────────────────────

vi.mock('@/config/db/prisma', () => {
  const mock = {
    device: { findMany: vi.fn() },
    user: { findMany: vi.fn() },
    // Sender-side tables exist on the mock so the real sender module (loaded
    // transitively by scheduler.ts) can be imported without its prisma
    // reference exploding at call-time. runEngineTick never touches them.
    notificationLog: { create: vi.fn(), update: vi.fn(), findMany: vi.fn() },
  };
  return { default: mock };
});

// runEngineBatch is mocked so we can capture the userIds the scheduler picked,
// without dragging in the full candidate → rank → send pipeline.
vi.mock('@/services/notifications/engine', () => ({
  runEngineBatch: vi.fn().mockResolvedValue({ processed: 0, sent: 0 }),
}));

// Sender-side leaf boundaries — scheduler.ts imports sender (for processReceipts),
// and sender imports these. They are not invoked by runEngineTick but are mocked
// to keep the test hermetic (no axios, no device row writes, no activity events).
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
import { runEngineBatch } from '@/services/notifications/engine';
import { runEngineTick } from '@/services/notifications/scheduler';
import { NOTIFICATION_CONFIG } from '@/notifications/constants';

// ─── fixtures ────────────────────────────────────────────────────────────────

const mp = prisma as unknown as {
  device: { findMany: ReturnType<typeof vi.fn> };
  user: { findMany: ReturnType<typeof vi.fn> };
};
const mockRunEngineBatch = runEngineBatch as unknown as ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
  mockRunEngineBatch.mockResolvedValue({ processed: 0, sent: 0 });
  mp.device.findMany.mockResolvedValue([]);
  mp.user.findMany.mockResolvedValue([]);
});

// ─── runEngineTick ───────────────────────────────────────────────────────────

describe('runEngineTick — candidate selection (Phase 17/40/44)', () => {
  it('selects users with active device + notificationsEnabled + not archived (timezone OPTIONAL — null users fall back to server-local)', async () => {
    // u1 qualifies. u2 has device but archived. u3 has device but no timezone
    // — u3 is NO LONGER excluded: timezoneless users fall back to the server's
    // local timezone downstream instead of being silently dropped.
    // u4 has NO active device → never even reaches the user query.
    mp.device.findMany.mockResolvedValue([
      { userId: 'u1' },
      { userId: 'u2' },
      { userId: 'u3' },
    ]);
    // The real prisma would filter at the DB; we simulate by returning only u1.
    mp.user.findMany.mockResolvedValue([{ id: 'u1' }]);

    await runEngineTick();

    // (a) device.findMany asked for distinct active-device userIds, paginated.
    const deviceCall = mp.device.findMany.mock.calls[0][0];
    expect(deviceCall.where).toEqual({ isActive: true });
    expect(deviceCall.distinct).toEqual(['userId']);
    expect(deviceCall.select).toEqual({ userId: true });
    expect(deviceCall.take).toBe(NOTIFICATION_CONFIG.schedulerBatchSize);

    // (b) user.findMany received the device-userids in `id.in` AND the engine-
    // relevant filters (notificationsEnabled, not archived). Timezone is NOT
    // required — the engine defaults null to UTC in buildNotificationContext.
    const userCall = mp.user.findMany.mock.calls[0][0];
    expect(userCall.where.id.in).toEqual(['u1', 'u2', 'u3']);
    expect(userCall.where.notificationsEnabled).toBe(true);
    expect(userCall.where.timezone).toBeUndefined();
    expect(userCall.where.archived).toBe(false);
    expect(userCall.select).toEqual({ id: true });
    expect(userCall.take).toBe(NOTIFICATION_CONFIG.schedulerBatchSize);

    // (c) Only the qualifying user (u1) is handed to the engine.
    expect(mockRunEngineBatch).toHaveBeenCalledTimes(1);
    expect(mockRunEngineBatch).toHaveBeenCalledWith(['u1']);
  });

  it('respects schedulerBatchSize pagination on both queries', async () => {
    // Even if the device table returns the full batch, both findMany calls must
    // cap at schedulerBatchSize — the user query cap prevents a runaway fan-out
    // when the device index is much larger than the engine can chew per tick.
    mp.device.findMany.mockResolvedValue([{ userId: 'u1' }]);
    mp.user.findMany.mockResolvedValue([{ id: 'u1' }]);

    await runEngineTick();

    expect(mp.device.findMany.mock.calls[0][0].take).toBe(
      NOTIFICATION_CONFIG.schedulerBatchSize
    );
    expect(mp.user.findMany.mock.calls[0][0].take).toBe(
      NOTIFICATION_CONFIG.schedulerBatchSize
    );
  });

  it('skips users that appear in device rows but fail the user filter', async () => {
    // devices exist for u1/u2/u3, but every user fails the post-filter (e.g.
    // all archived, or notifications disabled app-wide). Engine must not run.
    mp.device.findMany.mockResolvedValue([
      { userId: 'u1' },
      { userId: 'u2' },
      { userId: 'u3' },
    ]);
    mp.user.findMany.mockResolvedValue([]); // everyone filtered out

    await runEngineTick();

    // user.findMany was still issued (so the filter is applied), but the empty
    // survivor list short-circuits before runEngineBatch.
    expect(mp.user.findMany).toHaveBeenCalledTimes(1);
    expect(mockRunEngineBatch).not.toHaveBeenCalled();
  });

  it('empty candidate set (no active devices) short-circuits without invoking runEngineBatch', async () => {
    // No active devices → device findMany returns [], the tick short-circuits
    // before user.findMany is even issued, and runEngineBatch is never invoked.
    // (The scheduler's contract: never hand an empty list to the engine.)
    mp.device.findMany.mockResolvedValue([]);

    const result = await runEngineTick();

    expect(result).toBeUndefined(); // runEngineTick returns void
    expect(mp.user.findMany).not.toHaveBeenCalled();
    expect(mockRunEngineBatch).not.toHaveBeenCalled();
  });

  it('deduplicates multi-device users via prisma distinct (no JS-side dedup)', async () => {
    // The scheduler asks prisma for `distinct: ['userId']` and trusts the DB to
    // collapse a user with N devices into one row. There is NO JS-side dedup,
    // so the device rows returned here are passed through verbatim — if prisma
    // honored `distinct`, deviceUserIds has no duplicates and runEngineBatch
    // receives each userId once.
    mp.device.findMany.mockResolvedValue([{ userId: 'u1' }, { userId: 'u2' }]);
    mp.user.findMany.mockResolvedValue([{ id: 'u1' }, { id: 'u2' }]);

    await runEngineTick();

    // The dedup contract is the `distinct` option on device.findMany (asserted
    // in the first test); here we confirm the survivor list flows straight
    // through to runEngineBatch without further filtering.
    expect(mockRunEngineBatch).toHaveBeenCalledWith(['u1', 'u2']);
  });

  it('is best-effort — a prisma rejection is swallowed, never thrown', async () => {
    // The in-flight guard lives in a `finally`; a rejected query must not escape
    // the tick (node-cron would surface it as an unhandled rejection).
    mp.device.findMany.mockRejectedValue(new Error('mongo failover'));

    await expect(runEngineTick()).resolves.toBeUndefined();
    expect(mockRunEngineBatch).not.toHaveBeenCalled();
  });

  it('is best-effort — a runEngineBatch rejection is swallowed, never thrown', async () => {
    mp.device.findMany.mockResolvedValue([{ userId: 'u1' }]);
    mp.user.findMany.mockResolvedValue([{ id: 'u1' }]);
    mockRunEngineBatch.mockRejectedValue(new Error('engine blew up'));

    await expect(runEngineTick()).resolves.toBeUndefined();
  });
});

// ─── Idempotency note (documentation, not re-tested) ─────────────────────────
//
// `runEngineTick` may fire multiple times within the same user-local day (e.g.
// a cron overlap that survives the in-flight guard, or a manual re-trigger).
// Duplication is deduped DOWNSTREAM by the engine, not by the scheduler:
//   - `eligibility.computeIdempotencyKey(candidate, ctx)` is deterministic in
//     (candidate entityId/type/reason, ctx.userId, ctx.localDate).
//   - `eligibility.alreadySentToday` checks the NotificationLog table for a row
//     with that key dated today and drops the candidate before send.
// Coverage of that dedup path lives in engine.test.ts + eligibility.test.ts.
