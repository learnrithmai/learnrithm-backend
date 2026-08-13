/**
 * backend/src/services/notifications/adminProfile.ts
 *
 * Debug inspection profile (spec Phase 49) + developer self-test mode
 * (spec Phase 50).
 *
 * buildDebugProfile() assembles a PII-free snapshot of a user's notification
 * state for the authenticated user themselves: NO raw push tokens, NO email,
 * NO rendered body (metadata only). triggerSelfTest() sends exactly one
 * notification of a caller-chosen type to the requesting user only — it never
 * accepts a target userId from the request.
 *
 * Both functions take a `userId` argument explicitly so the route layer is
 * forced to pass `req.user.id`; there is no overload that accepts a foreign id.
 */
import prisma from '@/config/db/prisma';
import { buildNotificationContext } from '@/services/notifications/learnerProfile';
import { runEngineForUser } from '@/services/notifications/engine';
import {
  sendNotification,
  NotificationType
} from '@/services/notificationRouter';

/** Set of router-known NotificationType string values. */
const KNOWN_TYPES: ReadonlySet<string> = new Set<string>(
  Object.values(NotificationType)
);

/**
 * Readable "real" titles per type. The push title becomes
 * `[Test] <realTitle>`. Kept here (not in copy/templates) because self-test
 * copy is a debug concern, not user-facing engagement copy.
 */
const TEST_TITLES: Partial<Record<NotificationType, string>> = {
  [NotificationType.COURSE_READY]: 'Your course is ready',
  [NotificationType.QUIZ_READY]: 'Your quiz is ready',
  [NotificationType.DAILY_LEARNING]: 'Ready for today’s session?',
  [NotificationType.STREAK_AT_RISK]: 'Keep your streak going',
  [NotificationType.STREAK_MILESTONE]: 'Streak milestone reached',
  [NotificationType.COURSE_CONTINUATION]: 'Pick your course back up',
  [NotificationType.ABANDONED_LESSON]: 'Finish your lesson',
  [NotificationType.ABANDONED_QUIZ]: 'Finish your quiz',
  [NotificationType.QUIZ_PERFORMANCE]: 'Quiz update',
  [NotificationType.REENGAGEMENT]: 'Come back to learning',
  [NotificationType.LIMIT_WARNING]: "You're approaching your limit",
  [NotificationType.LIMIT_REACHED]: 'Monthly limit reached',
  [NotificationType.WELCOME_PRO]: 'Welcome to Pro'
};

/** Type guard: is `value` a router-known NotificationType value? */
export function isKnownNotificationType(
  value: unknown
): value is NotificationType {
  return typeof value === 'string' && KNOWN_TYPES.has(value);
}

/**
 * Build a debug profile for the authenticated user. Spec Phase 49.
 *
 * Returns a PII-free snapshot:
 *   - context ........ streak / localHour / timezone / prefs / recent reasons / today's count
 *   - devices ........ active devices (platform + lastSeenAt + appVersion — NEVER pushToken)
 *   - nextScheduled .. earliest engine candidate's type + scheduledFor
 *   - recentLogs ..... last 10 NotificationLog rows (metadata only — body omitted)
 *   - recentActivity . last 10 UserActivityEvent types
 *
 * Each subsystem is gathered independently so a failure in one (e.g. engine
 * not yet bootstrapped) degrades gracefully instead of 500-ing the profile.
 */
export async function buildDebugProfile(userId: string): Promise<object> {
  // ── Context summary (PII-free projection of NotificationContext) ──────────
  let context: unknown;
  try {
    const ctx = await buildNotificationContext(userId);
    if (!ctx) {
      // No push channel / no profile — degrade gracefully, never 500.
      context = { error: 'context_unavailable: no notification profile' };
    } else {
      // Project only safe fields. Never forward the raw object — it could grow
      // sensitive fields later without this call-site noticing.
      context = {
        currentStreak: ctx.currentStreak,
        longestStreak: ctx.longestStreak,
        streakStatus: ctx.streakStatus,
        timezone: ctx.timezone,
        localDate: ctx.localDate,
        localHour: ctx.localHour,
        notificationsToday: ctx.notificationsToday,
        lastNotificationAt: ctx.lastNotificationAt ?? null,
        lastLearningAt: ctx.lastLearningAt ?? null,
        recentNotificationReasons: ctx.recentNotificationReasons,
        preferredLearningHour: ctx.preferredLearningHour ?? null,
        activeCourseName: ctx.activeCourseName ?? null,
        activeQuizName: ctx.activeQuizName ?? null,
        unfinishedCourseCount: ctx.unfinishedCourseCount,
        unfinishedQuizCount: ctx.unfinishedQuizCount,
        prefs: ctx.prefs
      };
    }
  } catch (err) {
    context = {
      error: `context_unavailable: ${
        err instanceof Error ? err.message : String(err)
      }`
    };
  }

  // ── Next-scheduled hint (earliest engine candidate) ──────────────────────
  let nextScheduled: { type: string | null; scheduledFor: Date | null; error?: string };
  try {
    nextScheduled = extractNextScheduled(await runEngineForUser(userId));
  } catch (err) {
    nextScheduled = {
      type: null,
      scheduledFor: null,
      error: `engine_unavailable: ${
        err instanceof Error ? err.message : String(err)
      }`
    };
  }

  // ── DB-backed sections (parallel) — explicit selects, NO pushToken/body ──
  const [devices, recentLogs, recentActivity] = await Promise.all([
    prisma.device.findMany({
      where: { userId, isActive: true },
      // pushToken is intentionally absent.
      select: {
        platform: true,
        appVersion: true,
        bundleId: true,
        isActive: true,
        lastSeenAt: true,
        invalidAt: true
      },
      orderBy: { lastSeenAt: 'desc' },
      take: 20
    }),
    prisma.notificationLog.findMany({
      where: { userId },
      // body is intentionally absent — metadata only.
      select: {
        type: true,
        reason: true,
        status: true,
        provider: true,
        scheduledFor: true,
        sentAt: true,
        openedAt: true,
        dismissedAt: true,
        errorMessage: true,
        createdAt: true
      },
      orderBy: { createdAt: 'desc' },
      take: 10
    }),
    prisma.userActivityEvent.findMany({
      where: { userId },
      select: { eventType: true, occurredAt: true },
      orderBy: { occurredAt: 'desc' },
      take: 10
    })
  ]);

  return {
    context,
    devices,
    nextScheduled,
    recentLogs,
    recentActivity
  };
}

/**
 * Send exactly ONE test notification of `type` to `userId` (the authenticated
 * user). Spec Phase 50.
 *
 * The push title is prefixed `[Test] <real title>` so it is unmistakable on
 * the device and in logs. `data.test = true` lets the client recognize and
 * suppress analytics attribution for self-tests.
 *
 * @throws Error if `type` is not a router-known NotificationType.
 */
export async function triggerSelfTest(
  userId: string,
  type: NotificationType
): Promise<{ success: boolean }> {
  if (!isKnownNotificationType(type)) {
    throw new Error(`Unknown notification type: ${String(type)}`);
  }
  const realTitle = TEST_TITLES[type] ?? 'Test notification';
  const result = await sendNotification(
    type,
    userId,
    `[Test] ${realTitle}`,
    'This is a test notification sent from the developer self-test tool.',
    { test: true, testType: type, source: 'self_test' }
  );
  return { success: result.success };
}

/**
 * Extract the earliest scheduled candidate from an engine result.
 * Handles either a `RankedCandidate[]` or a `{ candidates: RankedCandidate[] }`
 * shape, since the engine's exact envelope may differ across iterations.
 */
function extractNextScheduled(
  result: unknown
): { type: string | null; scheduledFor: Date | null } {
  const candidates: unknown = Array.isArray(result)
    ? result
    : (result as { candidates?: unknown } | null | undefined)?.candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return { type: null, scheduledFor: null };
  }
  let earliestDate: Date | null = null;
  let earliestType: string | null = null;
  for (const raw of candidates) {
    const cand = raw as Record<string, unknown> | null;
    const sf = cand?.scheduledFor;
    if (sf instanceof Date && (earliestDate === null || sf < earliestDate)) {
      earliestDate = sf;
      earliestType =
        typeof cand?.type === 'string' ? (cand.type as string) : null;
    }
  }
  return { type: earliestType, scheduledFor: earliestDate };
}
