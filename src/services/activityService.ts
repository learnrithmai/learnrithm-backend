/**
 * activityService — the append-only learner activity event log + query helpers.
 *
 * This is the personalization signal source for the notification engine
 * (spec Phase 4/7): every learning action emits an event here, fire-and-forget,
 * so a logging failure NEVER blocks the learning transaction. The query helpers
 * (lastLearningAt, preferredLearningHour, recentEventTypes, countNotificationsToday)
 * feed buildNotificationContext, which the engine ranks on.
 *
 * Design notes:
 *  - `recordEvent` is the ONLY function contractually required to be swallow-safe
 *    (spec). The query helpers follow the same defensive pattern (try/catch +
 *    safe default + console.warn) so a transient DB blip can never crash the
 *    engine — but they surface the failure via warn so it isn't silent.
 *  - All TZ math goes through streakEngine's `localHour` / `localDayString` so
 *    the "day" boundary is consistently the user's local midnight.
 *  - Queries lean on the indexes that exist on UserActivityEvent
 *    ([userId, occurredAt], [userId, eventType, occurredAt]) and NotificationLog
 *    ([userId, createdAt]).
 */
import type { Prisma } from '@prisma/client';

import prisma from '@/config/db/prisma';
import { ActivityEventType } from '@/notifications/constants';
import { localDayString, localHour } from '@/utils/streakEngine';

/** Event types that count as genuine "learning" activity (spec Phase 4). */
export const LEARNING_EVENT_TYPES: string[] = [
  ActivityEventType.COURSE_LESSON_COMPLETED,
  ActivityEventType.QUIZ_COMPLETED,
  ActivityEventType.LEARNING_SESSION_COMPLETED,
  ActivityEventType.AI_TEACHER_USED,
  ActivityEventType.COURSE_STARTED,
];

/** NotificationLog statuses that represent a real delivery to the user. */
export const DELIVERED_NOTIFICATION_STATUSES: string[] = [
  'sent',
  'delivered',
  'opened',
  'converted',
];

// ─── recordEvent (fire-and-forget) ───────────────────────────────────────────

export interface RecordEventInput {
  userId: string;
  eventType: ActivityEventType | string;
  entityId?: string;
  entityType?: string;
  metadata?: Record<string, unknown>;
  occurredAt?: Date;
}

/**
 * Append a learner activity event. FIRE-AND-FORGET SAFE: this function must
 * NEVER throw — callers invoke it as `recordEvent({...}).catch(() => {})` and a
 * logging failure must not propagate into the learning transaction. Validates
 * userId non-empty (no-op + warn otherwise).
 */
export async function recordEvent(input: RecordEventInput): Promise<void> {
  try {
    if (!input || typeof input.userId !== 'string' || input.userId.trim() === '') {
      console.warn('[activityService.recordEvent] invalid userId — event dropped', {
        userId: input?.userId,
        eventType: input?.eventType,
      });
      return;
    }
    await prisma.userActivityEvent.create({
      data: {
        userId: input.userId,
        eventType: String(input.eventType),
        entityId: input.entityId ?? null,
        entityType: input.entityType ?? null,
        metadata: input.metadata as Prisma.InputJsonValue | undefined,
        occurredAt: input.occurredAt ?? new Date(),
      },
    });
  } catch (err) {
    // Swallowed on purpose. The learning transaction continues regardless.
    console.warn('[activityService.recordEvent] write failed (swallowed)', {
      userId: input?.userId,
      eventType: input?.eventType,
      err,
    });
  }
}

// ─── lastLearningAt ──────────────────────────────────────────────────────────

/**
 * Most-recent learning activity timestamp. Falls back to UserProgress.lastActive
 * when no learning event has been emitted yet (e.g. pre-Phase-7 users whose
 * only streak signal is lastActive). Uses the [userId, eventType, occurredAt]
 * index via the `eventType in [...]` filter.
 */
export async function lastLearningAt(userId: string): Promise<Date | null> {
  if (!userId) return null;
  try {
    const [lastEvent, progress] = await Promise.all([
      prisma.userActivityEvent.findFirst({
        where: { userId, eventType: { in: LEARNING_EVENT_TYPES } },
        orderBy: { occurredAt: 'desc' },
        select: { occurredAt: true },
      }),
      prisma.userProgress.findUnique({
        where: { userId },
        select: { lastActive: true },
      }),
    ]);
    const a = lastEvent?.occurredAt ?? null;
    const b = progress?.lastActive ?? null;
    if (!a) return b;
    if (!b) return a;
    return a.getTime() >= b.getTime() ? a : b;
  } catch (err) {
    console.warn('[activityService.lastLearningAt] failed', { userId, err });
    return null;
  }
}

// ─── preferredLearningHour ───────────────────────────────────────────────────

/** Look back window for the preferred-hour mode (spec Phase 12). */
const PREFERRED_HOUR_WINDOW_DAYS = 30;
/** Fewer than this many events = not enough signal to infer a habit. */
const PREFERRED_HOUR_MIN_EVENTS = 3;

/**
 * The user's habitual local learning hour (0–23), computed as the MODE of
 * `localHour(event.occurredAt, tz)` over learning events in the last 30 days.
 * Returns null when there are fewer than `PREFERRED_HOUR_MIN_EVENTS` events
 * (spec Phase 12: "not enough signal"). Ties broken by earliest hour so the
 * result is deterministic.
 *
 * `tz` is optional: if the caller already has the user's timezone (e.g.
 * buildNotificationContext does), pass it to skip a redundant User lookup.
 */
export async function preferredLearningHour(
  userId: string,
  tz?: string
): Promise<number | null> {
  if (!userId) return null;
  try {
    let timezone = tz;
    if (!timezone) {
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { timezone: true },
      });
      timezone = user?.timezone || 'UTC';
    }

    const since = new Date(Date.now() - PREFERRED_HOUR_WINDOW_DAYS * 86_400_000);
    const events = await prisma.userActivityEvent.findMany({
      where: {
        userId,
        eventType: { in: LEARNING_EVENT_TYPES },
        occurredAt: { gte: since },
      },
      select: { occurredAt: true },
      orderBy: { occurredAt: 'desc' },
      take: 500, // bound the scan; 30d of learning events is well under this
    });

    if (events.length < PREFERRED_HOUR_MIN_EVENTS) return null;

    // Count occurrences of each local hour, then pick the MODE in a separate
    // pass so tie-breaking (earliest hour wins) is independent of event order.
    const counts = new Map<number, number>();
    for (const ev of events) {
      const h = localHour(ev.occurredAt, timezone);
      counts.set(h, (counts.get(h) ?? 0) + 1);
    }
    let bestHour = -1;
    let bestCount = 0;
    for (const [h, c] of counts) {
      if (c > bestCount || (c === bestCount && h < bestHour)) {
        bestCount = c;
        bestHour = h;
      }
    }
    return bestCount > 0 ? bestHour : null;
  } catch (err) {
    console.warn('[activityService.preferredLearningHour] failed', { userId, err });
    return null;
  }
}

// ─── recentEventTypes ────────────────────────────────────────────────────────

/**
 * Distinct event types since `since`, ordered by most-recent occurrence. Bounded
 * by `take` (the ActivityEventType union has ~17 values, so this is naturally
 * small) — used by candidate generators to shape "what has the learner been
 * doing lately".
 */
export async function recentEventTypes(userId: string, since: Date): Promise<string[]> {
  if (!userId) return [];
  try {
    const events = await prisma.userActivityEvent.findMany({
      where: { userId, occurredAt: { gte: since } },
      select: { eventType: true, occurredAt: true },
      orderBy: { occurredAt: 'desc' },
      take: 200,
    });
    const seen = new Set<string>();
    const out: string[] = [];
    for (const e of events) {
      if (!seen.has(e.eventType)) {
        seen.add(e.eventType);
        out.push(e.eventType);
      }
    }
    return out;
  } catch (err) {
    console.warn('[activityService.recentEventTypes] failed', { userId, err });
    return [];
  }
}

// ─── countNotificationsToday ─────────────────────────────────────────────────

/**
 * Count NotificationLog rows actually delivered to the user (status in
 * DELIVERED_NOTIFICATION_STATUSES) whose local calendar day, in the user's TZ,
 * matches `localDate`.
 *
 * `localDate` is the caller's already-computed "YYYY-MM-DD in user TZ" (e.g.
 * from buildNotificationContext). Stored timestamps are UTC, so we widen the
 * DB query to a ±1-day window around `localDate` (covers any TZ offset up to
 * ±14h) and then filter precisely with `localDayString(row.createdAt, tz)`.
 * `tz` is optional for the same reason as `preferredLearningHour`.
 */
export async function countNotificationsToday(
  userId: string,
  localDate: string,
  tz?: string
): Promise<number> {
  if (!userId || !localDate) return 0;
  try {
    let timezone = tz;
    if (!timezone) {
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { timezone: true },
      });
      timezone = user?.timezone || 'UTC';
    }

    const dayStart = new Date(localDate + 'T00:00:00Z');
    if (isNaN(dayStart.getTime())) return 0;
    const from = new Date(dayStart.getTime() - 86_400_000);
    const to = new Date(dayStart.getTime() + 2 * 86_400_000);

    const rows = await prisma.notificationLog.findMany({
      where: {
        userId,
        createdAt: { gte: from, lte: to },
        status: { in: DELIVERED_NOTIFICATION_STATUSES },
      },
      select: { createdAt: true },
      take: 200, // safety bound; daily caps keep this small
    });

    let count = 0;
    for (const r of rows) {
      if (localDayString(r.createdAt, timezone) === localDate) count += 1;
    }
    return count;
  } catch (err) {
    console.warn('[activityService.countNotificationsToday] failed', { userId, localDate, err });
    return 0;
  }
}
