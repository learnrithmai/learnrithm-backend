/**
 * Streak Reminder Service (rewritten)
 *
 * Single responsibility: send the "streak at-risk" evening reminder to users
 * whose LOCAL clock reads NOTIFICATION_CONFIG.streakAtRiskLocalHour (20:00) and
 * who have NOT yet been active today (their timezone). The reminder uses the
 * Learnrithm voice — calm, factual, no emoji spam, no "don't lose your streak".
 *
 * Why hourly: a single cron in UTC cannot fire at everyone's local 8pm. We tick
 * once an hour and let each tick filter to the cohort whose current local hour
 * is exactly the target. Every timezone is therefore covered at its own 8pm.
 *
 * What was deleted (and why):
 *   - `getUsersNeedingStreakReminder` / `processStreakReminderBatch` /
 *     `processAllStreakReminders` / `STREAK_REMINDER_HOURS`: read the GHOST
 *     `User.currentStreak`/`lastStreakDate` fields that the new streak engine
 *     never writes — they were always null/zero, so the legacy job was a no-op.
 *   - `STREAK_MILESTONES` local constant: milestones now come from
 *     `@/notifications/constants` (single source of truth) via `isStreakMilestone`.
 *   - `scheduleStreakReminders` / the 9am/12pm/6pm triple schedule + the
 *     `Notifier`-based dedup: replaced by the single hourly sweep below using
 *     `NotificationLog.idempotencyKey` for dedup.
 *   - OneSignal direct dispatch: routed through `notificationRouter` now.
 *
 * Streak source of truth: `UserProgress` (NOT `User.currentStreak`).
 */

import cron from 'node-cron';
import prisma from '@/config/db/prisma';
import logger from '@/utils/chalkLogger';
import { localHour, localDayString } from '@/utils/streakEngine';
import {
  NotificationType,
  NotificationReason,
  NotificationStatus,
  NOTIFICATION_CONFIG,
  idempotencyKey,
} from '@/notifications/constants';
import * as notificationRouter from '@/services/notificationRouter';

// Double-register guard (dev hot-reload, multiple init calls).
let registered = false;

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Register the streak-at-risk sweep. ONE node-cron job, hourly at a safe
 * off-:00/:30 offset (`7 * * * *`) to avoid colliding with every other
 * scheduler on the planet that fires on the hour.
 *
 * Called by `server.ts` at boot. Takes no args — the legacy `forceStart` flag
 * was a dev affordance this codebase no longer uses (server.ts already gates
 * schedulers by env).
 */
export function initStreakReminderScheduler(): void {
  if (registered) {
    logger.info('[StreakReminder] already registered — skipping');
    return;
  }
  registered = true;

  cron.schedule('7 * * * *', () => {
    runStreakAtRiskSweep().catch((err) => {
      logger.error(
        '[StreakReminder] sweep failed:',
        err instanceof Error ? err.message : String(err)
      );
    });
  });

  logger.info('[StreakReminder] registered hourly streak-at-risk sweep at :07');
}

/**
 * One sweep tick. Returns counts for observability.
 *
 * For each candidate user (active devices OR legacy expoPushToken, notifications
 * on, timezone known, not archived), in their target local hour, with a live
 * streak and no activity yet today, and no prior STREAK_AT_RISK send for this
 * local date: send the reminder and write the NotificationLog idempotency row.
 */
export async function runStreakAtRiskSweep(
  now: Date = new Date()
): Promise<{ processed: number; notified: number }> {
  let processed = 0;
  let notified = 0;
  const batchSize = NOTIFICATION_CONFIG.schedulerBatchSize;
  const targetHour = NOTIFICATION_CONFIG.streakAtRiskLocalHour;

  try {
    // Device has no Prisma relation to User — pull the distinct set of userIds
    // with an active device once, then OR it into the User query below.
    const deviceRows = await prisma.device.findMany({
      where: { isActive: true },
      select: { userId: true },
      distinct: ['userId'],
      take: 5000, // bounded safety cap for very large device tables
    });
    const deviceUserIds = [...new Set(deviceRows.map((d) => d.userId))];

    // Cursor-paginate over User so a large user base is processed in
    // `schedulerBatchSize` chunks rather than one unbounded query.
    let cursor: string | undefined;
    while (true) {
      const page = await prisma.user.findMany({
        where: {
          archived: false,
          notificationsEnabled: true,
          // Timezone optional: users without one fall back to the server's
          // local timezone (localHour handles null) instead of never getting
          // streak reminders at all.
          ...(deviceUserIds.length > 0
            ? { OR: [{ expoPushToken: { not: null } }, { id: { in: deviceUserIds } }] }
            : { expoPushToken: { not: null } }),
        },
        orderBy: { id: 'asc' },
        take: batchSize,
        ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
        select: { id: true, timezone: true },
      });

      if (page.length === 0) break;

      for (const user of page) {
        processed++;
        try {
          const sent = await processStreakAtRiskUser(user.id, user.timezone ?? null, now, targetHour);
          if (sent) notified++;
        } catch (err) {
          // One user's failure must not abort the whole sweep.
          logger.warn(
            `[StreakReminder] user ${user.id} failed:`,
            err instanceof Error ? err.message : String(err)
          );
        }
      }

      if (page.length < batchSize) break;
      cursor = page[page.length - 1].id;
    }

    if (processed > 0) {
      logger.info(`[StreakReminder] processed=${processed} notified=${notified}`);
    }
    return { processed, notified };
  } catch (err) {
    logger.error(
      '[StreakReminder] sweep fatal:',
      err instanceof Error ? err.message : String(err)
    );
    return { processed, notified };
  }
}

// ─── Per-user logic ──────────────────────────────────────────────────────────

/**
 * Send the streak-at-risk reminder to a single user if every gate passes.
 * Returns true when a notification was actually dispatched + logged.
 */
async function processStreakAtRiskUser(
  userId: string,
  timezone: string | null,
  now: Date,
  targetHour: number
): Promise<boolean> {
  if (!timezone) return false;

  // Gate 1: only fire in the user's configured local hour.
  if (localHour(now, timezone) !== targetHour) return false;

  // Gate 1.5: this path pushes via the legacy `User.expoPushToken` (the router
  // no-ops without it). Skip BEFORE touching progress/log tables — device-less
  // users used to burn a phantom log row per day here.
  const pushable = await prisma.user.findUnique({
    where: { id: userId },
    select: { expoPushToken: true, notificationsEnabled: true },
  });
  if (!pushable?.expoPushToken || pushable.notificationsEnabled === false) return false;

  // Gate 2: must have a streak worth protecting.
  const progress = await prisma.userProgress.findUnique({
    where: { userId },
    select: { currentStreak: true, lastActive: true },
  });
  if (!progress) return false;
  const streak = Number(progress.currentStreak ?? 0);
  if (streak < 1) return false;

  // Gate 3: already active today (their TZ) → streak is safe, no need to nag.
  const todayStr = localDayString(now, timezone);
  const lastActive = progress.lastActive ? new Date(progress.lastActive) : null;
  if (lastActive && localDayString(lastActive, timezone) === todayStr) return false;

  // Gate 4: idempotency — already sent this local day.
  const key = idempotencyKey(userId, NotificationReason.STREAK_AT_RISK, todayStr);
  const already = await prisma.notificationLog.findFirst({
    where: { idempotencyKey: key, status: NotificationStatus.SENT },
    select: { id: true },
  });
  if (already) return false;

  // Learnrithm voice: calm, factual, uses the streak number, no emoji spam.
  const title = `${streak}-day streak`;
  const body = `Your ${streak}-day streak is still alive. One session keeps it going.`;

  const result = await notificationRouter.sendNotification(
    NotificationType.STREAK_AT_RISK as unknown as notificationRouter.NotificationType,
    userId,
    title,
    body,
    { type: NotificationType.STREAK_AT_RISK, streak, reason: NotificationReason.STREAK_AT_RISK }
  );

  // Log ONLY a real send. The router reports `success`; logging unconditionally
  // fabricated SENT rows for every user whose push failed — inflating send
  // analytics and letting the idempotency gate below swallow genuine retries.
  if (!result.success) return false;

  await prisma.notificationLog.create({
    data: {
      userId,
      type: NotificationType.STREAK_AT_RISK,
      reason: NotificationReason.STREAK_AT_RISK,
      title,
      body,
      status: NotificationStatus.SENT,
      idempotencyKey: key,
      entityType: 'streak',
      sentAt: now,
      data: { streak },
    },
  });

  return true;
}
