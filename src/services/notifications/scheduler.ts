/**
 * notifications/scheduler.ts
 *
 * Drives the engine + receipt processor on node-cron ticks (spec Phase 10/23/52).
 *
 * Two jobs:
 *  - Engine tick: every `NOTIFICATION_CONFIG.schedulerTickMinutes` minutes,
 *    select a batch of candidate userIds (active device, push enabled, tz set)
 *    and hand them to `runEngineBatch`.
 *  - Receipt tick: every 2 minutes, call `sender.processReceipts` to reconcile
 *    Expo push receipts into delivered/failed status.
 *
 * Both ticks are best-effort: a thrown error inside the engine never escapes
 * the cron callback, and overlaps are guarded by an in-flight flag so a slow
 * tick can't pile up on top of itself.
 *
 * Owned exports: `initNotificationEngineScheduler`, `runEngineTick`.
 */
import { withHeartbeat } from '@/services/monitoring/heartbeats';
import cron from 'node-cron';
import prisma from '@/config/db/prisma';
import { NOTIFICATION_CONFIG } from '@/notifications/constants';
import { runEngineBatch } from '@/services/notifications/engine';
import { processReceipts } from '@/services/notifications/sender';

// Guard against overlapping ticks. node-cron does not await the callback, so
// without this, a slow DB tick would be re-entered on the next interval and
// double-send. Cleared in a `finally` so a thrown tick always releases.
let engineTickInFlight = false;
let receiptTickInFlight = false;

// Guard against double-registration: if the server bootstrap (or a hot reload)
// calls `initNotificationEngineScheduler` twice, node-cron would happily
// register a second pair of ticks and double-fire. This latch makes the call
// idempotent for the process lifetime.
let schedulerRegistered = false;

// Ring-buffer cursor over the eligible-user list. The original query took
// the FIRST `schedulerBatchSize` users every tick with no rotation — fine at
// small scale, but with more notifiable users than the batch size everyone
// past the first page would NEVER be processed. The cursor advances by the
// batch size each tick and wraps, so every user is evaluated within
// ceil(total / batchSize) ticks regardless of scale. In-memory only: a
// restart re-begins at the top, which is harmless (worst case a user waits
// one extra cycle for their first evaluation).
let batchCursor = 0;

// ─── runEngineTick ───────────────────────────────────────────────────────────

/**
 * Select a batch of candidate userIds and run the engine over them.
 *
 * Candidate selection (mirrors spec): users that have at least one active
 * Device, push notifications enabled, and a timezone set (the engine's quiet-
 * hours + preferred-hour logic needs a tz to be meaningful). Limited to
 * `NOTIFICATION_CONFIG.schedulerBatchSize`.
 *
 * Best-effort: never throws. Returns void — callers (cron) ignore the result.
 */
export async function runEngineTick(): Promise<void> {
  if (engineTickInFlight) {
    console.warn('[scheduler] engine tick already in-flight; skipping');
    return;
  }
  engineTickInFlight = true;

  try {
    // Distinct userIds that own at least one active device. Mongo has no join,
    // so we resolve device-userids first, then filter by User fields. Distinct
    // on `userId` collapses multi-device users to a single engine run.
    // Id-only projections — cheap even at large user counts, and fetched in
    // FULL so the ring cursor can rotate through EVERYONE over time.
    const deviceRows = await prisma.device.findMany({
      where: { isActive: true },
      distinct: ['userId'],
      select: { userId: true }
    });

    const deviceUserIds = deviceRows.map((d) => d.userId).filter(Boolean);
    if (deviceUserIds.length === 0) return;

    // Filter to users who can actually receive notifications. Timezone is
    // OPTIONAL — users without one fall back to their most recent active
    // device's timezone downstream (the mobile client reports it there),
    // and finally to UTC, instead of being silently excluded.
    const users = await prisma.user.findMany({
      where: {
        id: { in: deviceUserIds },
        notificationsEnabled: true,
        archived: false
      },
      select: { id: true },
      orderBy: { id: 'asc' }
    });

    if (users.length === 0) return;

    // Rotate a batch out of the full eligible list (see `batchCursor`):
    // with more eligible users than the batch size, everyone still gets
    // evaluated within ceil(total / batchSize) ticks.
    const batch = Math.min(NOTIFICATION_CONFIG.schedulerBatchSize, users.length);
    const userIds: string[] = [];
    for (let i = 0; i < batch; i++) {
      userIds.push(users[(batchCursor + i) % users.length].id);
    }
    batchCursor = (batchCursor + batch) % Math.max(users.length, 1);

    await runEngineBatch(userIds);
  } catch (err: unknown) {
    console.warn('[scheduler] runEngineTick failed', err);
  } finally {
    engineTickInFlight = false;
  }
}

/**
 * Receipt tick body. Thin wrapper so the cron callback stays uniform with the
 * engine tick. Best-effort.
 */
async function runReceiptTick(): Promise<void> {
  if (receiptTickInFlight) {
    console.warn('[scheduler] receipt tick already in-flight; skipping');
    return;
  }
  receiptTickInFlight = true;
  try {
    await processReceipts();
  } catch (err: unknown) {
    console.warn('[scheduler] runReceiptTick failed', err);
  } finally {
    receiptTickInFlight = false;
  }
}

/** Test hook: reset the ring cursor so tests are order-independent. */
export function __resetSchedulerCursorForTests(): void {
  batchCursor = 0;
}

// ─── initNotificationEngineScheduler ─────────────────────────────────────────

/**
 * Register the engine + receipt cron jobs. Idempotent for the process lifetime —
 * a second call (e.g. from a hot reload or a bootstrap re-entry) logs and returns
 * without registering duplicate ticks.
 *
 * Engine cadence: every N minutes where N = schedulerTickMinutes (an
 * every-Nth-minute cron expression). Receipt cadence: every 2 minutes.
 */
export function initNotificationEngineScheduler(): void {
  if (schedulerRegistered) {
    console.warn('[scheduler] notification engine already initialized; skipping re-registration');
    return;
  }
  schedulerRegistered = true;

  const tickMinutes = NOTIFICATION_CONFIG.schedulerTickMinutes;
  // `*/N * * * *` — every Nth minute. node-cron validates the expression.
  const engineCron = `*/${tickMinutes} * * * *`;
  const receiptCron = '*/2 * * * *';

  cron.schedule(engineCron, () => {
    // Fire-and-forget: node-cron doesn't await; the in-flight flag serializes.
    withHeartbeat('engine-tick', () => runEngineTick()).catch((err: unknown) =>
      console.warn('[scheduler] engine tick promise rejected', err)
    );
  });

  cron.schedule(receiptCron, () => {
    runReceiptTick().catch((err: unknown) =>
      console.warn('[scheduler] receipt tick promise rejected', err)
    );
  });

  console.info(
    `[scheduler] notification engine initialized (engine every ${tickMinutes}m, receipts every 2m)`
  );
}
