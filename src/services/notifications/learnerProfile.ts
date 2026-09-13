/**
 * learnerProfile — build the NotificationContext the engine ranks on.
 *
 * Pulls the learner's current state from DB (User, UserProgress, UserCourse,
 * QuizResult, NotificationLog, Device) + activityService signals, and folds
 * them into a single NotificationContext (spec Phase 53). The context is the
 * only thing candidate generators / the ranker / eligibility gate see, so this
 * is where "who is the learner right now?" gets answered.
 *
 * Efficiency: every independent query runs in one Promise.all batch (no N+1).
 * The single sequential round-trip is the active-course title lookup — there is
 * no UserCourse→Course relation on the Mongo schema, so we resolve it with one
 * Course.findUnique after the batch.
 *
 * Push-token gate: returns null when the user has neither a legacy
 * `User.expoPushToken` nor any active Device row, so the engine never builds
 * candidates for unreachable users.
 */
import prisma from '@/config/db/prisma';
import {
  NOTIFICATION_CONFIG,
  StreakStatus,
} from '@/notifications/constants';
import type {
  NotificationContext,
  NotificationPreferenceFlags,
} from '@/notifications/types';
import {
  countNotificationsToday,
  lastLearningAt,
  preferredLearningHour,
} from '@/services/activityService';
// NOTE: deviceService is built by a sibling agent (Task #3). We import only the
// `getNotificationPreference(userId)` contract from it; do not redefine here.
import { getNotificationPreference } from '@/services/deviceService';
// Alias `localHour` → `computeLocalHour` to avoid a TDZ shadowing bug: a local
// `const localHour` further down would shadow this import and crash at runtime
// ("Cannot access 'localHour' before initialization") even though tsc accepts it.
import { localDayString, localHour as computeLocalHour, STREAK_RESTORE_WINDOW_HOURS } from '@/utils/streakEngine';

// ─── Preference normalization ────────────────────────────────────────────────

/**
 * The raw preference shape as Prisma returns it: optional fields are `T | null`
 * (Mongo optional columns), NOT `T | undefined`. Accept both so the deviceService
 * row can flow straight in without a manual reshape.
 */
type RawNotificationPreference = Partial<{
  [K in keyof NotificationPreferenceFlags]: NotificationPreferenceFlags[K] | null;
}>;

/** Defaults mirror NOTIFICATION_CONFIG + the NotificationPreference schema. */
export const DEFAULT_PREFS: NotificationPreferenceFlags = {
  enabled: true,
  learningReminders: true,
  courseReminders: true,
  quizReminders: true,
  streakReminders: true,
  milestones: true,
  reengagement: true,
  quietHoursEnabled: false,
  quietHoursStart: null,
  quietHoursEnd: null,
  preferredLocalHour: null,
  minHoursBetweenNotifications: NOTIFICATION_CONFIG.defaultMinHoursBetween,
  maxPerDay: NOTIFICATION_CONFIG.defaultMaxPerDay,
};

/**
 * Map the deviceService preference row to NotificationPreferenceFlags.
 * Defensive: deviceService may return null (no row yet / error) — fall back to
 * the per-category defaults so a missing prefs row never silently disables the
 * engine.
 */
export function normalizePrefs(
  raw: RawNotificationPreference | null | undefined
): NotificationPreferenceFlags {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_PREFS };
  return {
    enabled: raw.enabled ?? true,
    learningReminders: raw.learningReminders ?? true,
    courseReminders: raw.courseReminders ?? true,
    quizReminders: raw.quizReminders ?? true,
    streakReminders: raw.streakReminders ?? true,
    milestones: raw.milestones ?? true,
    reengagement: raw.reengagement ?? true,
    quietHoursEnabled: raw.quietHoursEnabled ?? false,
    quietHoursStart: raw.quietHoursStart ?? null,
    quietHoursEnd: raw.quietHoursEnd ?? null,
    preferredLocalHour: raw.preferredLocalHour ?? null,
    minHoursBetweenNotifications:
      raw.minHoursBetweenNotifications ?? NOTIFICATION_CONFIG.defaultMinHoursBetween,
    maxPerDay: raw.maxPerDay ?? NOTIFICATION_CONFIG.defaultMaxPerDay,
  };
}

// ─── Streak status derivation ────────────────────────────────────────────────

export interface DeriveStreakStatusInput {
  streakBrokenAt: Date | null;
  freezeCount: number;
  currentStreak: number;
  lastLearning: Date | null;
  /** Caller's local "YYYY-MM-DD" for `now`. */
  localDate: string;
  tz: string;
  now: Date;
}

/**
 * Derive the streak lifecycle status. Precedence (BROKEN → PROTECTED → AT_RISK
 * → ACTIVE):
 *   - BROKEN    : streakBrokenAt set and still within the paid-restore window.
 *   - PROTECTED : would-break today AND the user has ≥1 streak freeze (the
 *                 freeze would cover the miss), so the streak is not actually
 *                 at risk.
 *   - AT_RISK   : would-break today AND no freeze available.
 *   - ACTIVE    : learned today, or streak is 0 (nothing to lose).
 *
 * Note on ordering: the spec lists "AT_RISK" before "PROTECTED", but the
 * literal order would make PROTECTED unreachable (the would-break condition is
 * identical). PROTECTED must win over AT_RISK when a freeze covers the miss, so
 * it is checked first.
 */
export function deriveStreakStatus(input: DeriveStreakStatusInput): StreakStatus {
  const { streakBrokenAt, freezeCount, currentStreak, lastLearning, localDate, tz, now } = input;

  const learnedToday = lastLearning
    ? localDayString(lastLearning, tz) === localDate
    : false;

  // BROKEN: still inside the restore window (user can pay to revive it) AND
  // the learner hasn't already returned — once they log a new session day the
  // new streak is underway and a "your streak ended" message would be stale
  // (and demoralizing) exactly when they've just re-engaged.
  if (streakBrokenAt) {
    const windowMs = STREAK_RESTORE_WINDOW_HOURS * 3_600_000;
    const withinWindow = now.getTime() - streakBrokenAt.getTime() <= windowMs;
    if (withinWindow && !learnedToday) {
      return StreakStatus.BROKEN;
    }
  }

  const wouldBreak = !learnedToday && currentStreak >= 1;

  if (wouldBreak && freezeCount > 0) return StreakStatus.PROTECTED;
  if (wouldBreak) return StreakStatus.AT_RISK;
  return StreakStatus.ACTIVE;
}

// ─── buildNotificationContext ────────────────────────────────────────────────

/**
 * Build the NotificationContext for `userId` as of `now`. Returns null when the
 * user is missing or has no reachable push channel (no active Device AND no
 * legacy expoPushToken).
 */
export async function buildNotificationContext(
  userId: string,
  now: Date = new Date()
): Promise<NotificationContext | null> {
  if (!userId) return null;

  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { timezone: true, expoPushToken: true },
    });
    if (!user) return null;

    // Push-token gate: legacy expoPushToken OR an active, non-invalidated Device.
    let hasPushChannel = !!user.expoPushToken;
    if (!hasPushChannel) {
      const activeDevices = await prisma.device.count({
        where: { userId, isActive: true, invalidAt: null },
      });
      hasPushChannel = activeDevices > 0;
    }
    if (!hasPushChannel) return null;

    // Timezone: User.timezone is kept fresh by the expo-token registration
    // route (the mobile client sends its IANA tz on every token refresh).
    // UTC is the last resort only.
    const tz = user.timezone || 'UTC';
    const localDate = localDayString(now, tz);
    const localHour = computeLocalHour(now, tz);

    // Independent queries — batched to avoid N+1. `tz` is passed through to the
    // helpers that would otherwise re-fetch the User row.
    const [
      progress,
      lastLearning,
      activeUserCourse,
      unfinishedCourseCount,
      unfinishedQuizCount,
      preferredHour,
      notificationsToday,
      recentNotifs,
      prefsRaw,
    ] = await Promise.all([
      prisma.userProgress.findUnique({
        where: { userId },
        select: {
          currentStreak: true,
          maxStreak: true,
          lastActive: true,
          streakFreezeCount: true,
          streakBrokenAt: true,
        },
      }),
      lastLearningAt(userId),
      prisma.userCourse.findFirst({
        where: { userId, completedAt: null, lastAccessed: { not: null } },
        orderBy: { lastAccessed: 'desc' },
        select: { courseId: true },
      }),
      prisma.userCourse.count({ where: { userId, completedAt: null } }),
      // Unfinished quiz = a QuizResult row that was started but not completed.
      // (Chosen over TopicProgress.quizPending, which means "quiz checkpoint
      // reached, not yet started" — a different signal. Documented here so the
      // ABANDONED_QUIZ candidate generator can pick the source it needs.)
      prisma.quizResult.count({ where: { userId, completed: false } }),
      preferredLearningHour(userId, tz),
      countNotificationsToday(userId, localDate, tz),
      prisma.notificationLog.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        take: 5,
        select: { reason: true, createdAt: true },
      }),
      // deviceService may throw on its own DB issues — swallow so a prefs-layer
      // outage doesn't kill context building.
      getNotificationPreference(userId).catch(() => null),
    ]);

    // Resolve the active course title. No UserCourse→Course relation exists on
    // the Mongo schema, so this is a single follow-up lookup (best-effort).
    let activeCourseId: string | undefined;
    let activeCourseName: string | undefined;
    if (activeUserCourse?.courseId) {
      activeCourseId = activeUserCourse.courseId;
      try {
        const course = await prisma.course.findUnique({
          where: { id: activeUserCourse.courseId },
          select: { title: true, mainTopic: true },
        });
        activeCourseName = course?.title || course?.mainTopic || undefined;
      } catch {
        /* best-effort; name is optional */
      }
    }

    const currentStreak = Number(progress?.currentStreak ?? 0) || 0;
    const longestStreak = Number(progress?.maxStreak ?? 0) || 0;
    const streakStatus = deriveStreakStatus({
      streakBrokenAt: progress?.streakBrokenAt ?? null,
      freezeCount: progress?.streakFreezeCount ?? 0,
      currentStreak,
      lastLearning,
      localDate,
      tz,
      now,
    });

    return {
      userId,
      timezone: tz,
      localDate,
      localHour,
      now,
      currentStreak,
      longestStreak,
      streakStatus,
      lastLearningAt: lastLearning ?? undefined,
      activeCourseId,
      activeCourseName,
      unfinishedCourseCount,
      unfinishedQuizCount,
      preferredLearningHour: preferredHour ?? undefined,
      notificationsToday,
      lastNotificationAt: recentNotifs[0]?.createdAt,
      recentNotificationReasons: recentNotifs
        .map((n) => n.reason)
        .filter((r): r is string => typeof r === 'string' && r.length > 0),
      prefs: normalizePrefs(prefsRaw),
    };
  } catch (err) {
    console.warn('[buildNotificationContext] failed', { userId, err });
    return null;
  }
}
