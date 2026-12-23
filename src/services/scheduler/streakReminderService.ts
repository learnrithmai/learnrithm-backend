/**
 * Streak Reminder Service
 *
 * Evening streak protection, Duolingo-style:
 *   - 20:00 local  STREAK_AT_RISK     "Your 12-day streak ends at midnight"
 *   - 21:00 local  STREAK_LAST_CHANCE  last call, only if still not done and the
 *                                      at-risk nudge went out ≥45 min earlier
 *   - quiet hours (22:00–08:00 by default) — nothing is sent
 *   - when the learner then completes their first activity of the day, a
 *     "streak saved" push closes the loop (see `wasStreakNudgedToday`, used by
 *     sendStreakExtendedNotification).
 *
 * Reliability:
 *   - Runs from node-cron (:07 hourly + :37) AND from the Cloudflare Worker's
 *     scheduled() handler via POST /api/v2/internal/cron/streak-sweep, so a
 *     container restart or a missed cron no longer silently drops a sweep.
 *   - Catch-up: a user is eligible at ANY point in their local window
 *     [streakAtRiskLocalHour, quiet start), not only at exactly 20:00 — a sweep
 *     that missed 20:xx is picked up by the next run that evening.
 *   - Safe to run twice: an in-process in-flight latch plus the
 *     NotificationLog idempotency key (userId:reason:localDate) mean a second
 *     concurrent/overlapping run never double-sends.
 *
 * Delivery goes through the engine pipeline (buildNotificationContext →
 * template → checkEligibility → sendCandidate), i.e. every active Device,
 * preferences, quiet hours, receipt tracking. Users without a stored timezone
 * use UTC (never the server's zone) until the app reports theirs.
 *
 * Streak source of truth: `UserProgress` (via the context's streakStatus).
 */

import { withHeartbeat } from '@/services/monitoring/heartbeats';
import cron from 'node-cron';
import prisma from '@/config/db/prisma';
import logger from '@/utils/chalkLogger';
import { localHour, localDayString } from '@/utils/streakEngine';
import {
  NotificationReason,
  NotificationStatus,
  NOTIFICATION_CONFIG,
  StreakStatus,
  idempotencyKey,
} from '@/notifications/constants';
import { buildNotificationContext } from '@/services/notifications/learnerProfile';
import { buildImmediateCandidate } from '@/services/notifications/candidates';
import { checkEligibility } from '@/services/notifications/eligibility';
import { sendCandidate } from '@/services/notifications/sender';

let registered = false;
let sweepInFlight = false;

const SENT_LIKE = [
  NotificationStatus.SENT,
  NotificationStatus.DELIVERED,
  NotificationStatus.OPENED,
  NotificationStatus.CONVERTED,
];

export type StreakStage = 'at_risk' | 'last_chance';

// ─── Pure stage selection (unit-tested) ──────────────────────────────────────

/**
 * Which evening push (if any) is due for a learner whose streak is at risk.
 *
 * Window: [atRiskHour, quietStart). Inside it:
 *   - no at-risk sent today            → 'at_risk' (also the catch-up path when
 *                                         the exact 20:xx sweep was missed)
 *   - at-risk sent, hour ≥ lastChance,
 *     ≥ minGap ago, no last call yet   → 'last_chance'
 *   - otherwise                        → null
 */
export function pickStreakStage(input: {
  localHour: number;
  now: Date;
  atRiskSentAt: Date | null;
  lastChanceSent: boolean;
  atRiskHour?: number;
  lastChanceHour?: number;
  quietStart?: number;
  minGapMinutes?: number;
}): StreakStage | null {
  const atRiskHour = input.atRiskHour ?? NOTIFICATION_CONFIG.streakAtRiskLocalHour;
  const lastChanceHour = input.lastChanceHour ?? NOTIFICATION_CONFIG.streakLastChanceLocalHour;
  const quietStart = input.quietStart ?? NOTIFICATION_CONFIG.defaultQuietHoursStart;
  const minGapMs = (input.minGapMinutes ?? NOTIFICATION_CONFIG.streakLastChanceMinGapMinutes) * 60_000;

  if (input.localHour < atRiskHour || input.localHour >= quietStart) return null;
  if (!input.atRiskSentAt) return 'at_risk';
  if (input.lastChanceSent) return null;
  if (input.localHour < lastChanceHour) return null;
  if (input.now.getTime() - input.atRiskSentAt.getTime() < minGapMs) return null;
  return 'last_chance';
}

// ─── Scheduling ──────────────────────────────────────────────────────────────

/**
 * Register the sweep on node-cron twice an hour (:07 and :37) so the last-call
 * gap can be met inside the 21:00 hour. The Worker cron calls the same sweep
 * through the internal endpoint; overlap is harmless (see header).
 */
export function initStreakReminderScheduler(): void {
  if (registered) {
    logger.info('[StreakReminder] already registered — skipping');
    return;
  }
  registered = true;

  cron.schedule('7,37 * * * *', () => {
    withHeartbeat('streak-sweep', () => runStreakAtRiskSweep()).catch((err) => {
      logger.error('[StreakReminder] sweep failed:', err instanceof Error ? err.message : String(err));
    });
  });

  logger.info('[StreakReminder] registered streak sweep at :07 and :37');
}

/**
 * One sweep. Returns counts for observability. Never throws.
 * `skipped: true` when another sweep is already running in this process.
 */
export async function runStreakAtRiskSweep(
  now: Date = new Date()
): Promise<{ processed: number; notified: number; skipped?: boolean }> {
  if (sweepInFlight) return { processed: 0, notified: 0, skipped: true };
  sweepInFlight = true;

  let processed = 0;
  let notified = 0;
  const batchSize = NOTIFICATION_CONFIG.schedulerBatchSize;

  try {
    const deviceRows = await prisma.device.findMany({
      where: { isActive: true },
      select: { userId: true },
      distinct: ['userId'],
    });
    const deviceUserIds = [...new Set(deviceRows.map((d) => d.userId).filter(Boolean))];

    let cursor: string | undefined;
    while (true) {
      const page = await prisma.user.findMany({
        where: {
          archived: false,
          notificationsEnabled: true,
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
        // Cheap pre-filter before any per-user queries: outside the evening
        // window there is nothing to do.
        const tz = user.timezone || 'UTC';
        const hour = safeLocalHour(now, tz);
        if (
          hour < NOTIFICATION_CONFIG.streakAtRiskLocalHour ||
          hour >= NOTIFICATION_CONFIG.defaultQuietHoursStart
        ) {
          continue;
        }
        processed++;
        try {
          if (await processStreakUser(user.id, now)) notified++;
        } catch (err) {
          logger.warn(`[StreakReminder] user ${user.id} failed:`, err instanceof Error ? err.message : String(err));
        }
      }

      if (page.length < batchSize) break;
      cursor = page[page.length - 1].id;
    }

    if (processed > 0) logger.info(`[StreakReminder] processed=${processed} notified=${notified}`);
    return { processed, notified };
  } catch (err) {
    logger.error('[StreakReminder] sweep fatal:', err instanceof Error ? err.message : String(err));
    return { processed, notified };
  } finally {
    sweepInFlight = false;
  }
}

function safeLocalHour(now: Date, tz: string): number {
  try {
    return localHour(now, tz);
  } catch {
    return localHour(now, 'UTC');
  }
}

// ─── Per-user logic ──────────────────────────────────────────────────────────

/** Send the due evening push for one user. True when a push was sent. */
export async function processStreakUser(userId: string, now: Date = new Date()): Promise<boolean> {
  const ctx = await buildNotificationContext(userId, now);
  if (!ctx) return false; // no reachable device
  // AT_RISK = streak ≥ 1, nothing logged today, no freeze to cover the miss.
  if (ctx.streakStatus !== StreakStatus.AT_RISK) return false;

  const atRiskKey = idempotencyKey(userId, NotificationReason.STREAK_AT_RISK, ctx.localDate);
  const lastKey = idempotencyKey(userId, NotificationReason.STREAK_LAST_CHANCE, ctx.localDate);
  const logs = await prisma.notificationLog.findMany({
    where: { idempotencyKey: { in: [atRiskKey, lastKey] }, status: { in: SENT_LIKE } },
    select: { idempotencyKey: true, sentAt: true, createdAt: true },
  });
  const atRiskLog = logs.find((l) => l.idempotencyKey === atRiskKey);
  const stage = pickStreakStage({
    localHour: ctx.localHour,
    now,
    atRiskSentAt: atRiskLog ? atRiskLog.sentAt ?? atRiskLog.createdAt : null,
    lastChanceSent: logs.some((l) => l.idempotencyKey === lastKey),
  });
  if (!stage) return false;

  const reason =
    stage === 'at_risk' ? NotificationReason.STREAK_AT_RISK : NotificationReason.STREAK_LAST_CHANCE;
  const candidate = buildImmediateCandidate(reason, ctx, {}, { entityType: 'streak' });
  if (!candidate) return false;
  if (!checkEligibility(candidate, ctx).eligible) return false;

  const { sent } = await sendCandidate(candidate, ctx);
  return sent;
}

// ─── Streak-saved gate ───────────────────────────────────────────────────────

/**
 * Did this learner get an at-risk / last-call nudge today (their local day)?
 * The "streak saved" push is only sent when this is true, so it closes the
 * loop on a nudge instead of pinging after every lesson.
 */
export async function wasStreakNudgedToday(userId: string, now: Date = new Date()): Promise<boolean> {
  try {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { timezone: true } });
    const tz = user?.timezone || 'UTC';
    let localDate: string;
    try {
      localDate = localDayString(now, tz);
    } catch {
      localDate = localDayString(now, 'UTC');
    }
    const keys = [
      idempotencyKey(userId, NotificationReason.STREAK_AT_RISK, localDate),
      idempotencyKey(userId, NotificationReason.STREAK_LAST_CHANCE, localDate),
    ];
    const hit = await prisma.notificationLog.findFirst({
      where: { idempotencyKey: { in: keys }, status: { in: SENT_LIKE } },
      select: { id: true },
    });
    return hit !== null;
  } catch {
    return false;
  }
}
