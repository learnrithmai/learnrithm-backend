/**
 * notifications/constants.ts
 *
 * Central configuration + enum-like string unions for the personalized
 * notification & engagement system. This is the SINGLE source of truth that
 * every notification module imports — keeping 15 parallel-built modules
 * consistent.
 *
 * House style: this Mongo schema uses NO Prisma enums (every "enum" elsewhere
 * is a free-form String + comment). We follow the same pattern here — the
 * unions below are enforced at the TS boundary, and persisted as strings.
 */

// ─── Notification types ──────────────────────────────────────────────────────

/** Superset of the legacy router enum. Transactional + engine-driven engagement. */
export enum NotificationType {
  // transactional (event-triggered, sent immediately)
  COURSE_READY = 'course_ready',
  QUIZ_READY = 'quiz_ready',
  TOPICS_READY = 'topics_ready',
  LESSON_READY = 'lesson_ready',
  CHAT_REPLY = 'chat_reply',
  QUIZ_PARTICIPANT = 'quiz_participant',
  WELCOME_PRO = 'welcome_pro',
  LIMIT_WARNING = 'limit_warning',
  LIMIT_REACHED = 'limit_reached',
  XP_EARNED = 'xp_earned',
  LEVEL_UP = 'level_up',
  SUBSCRIPTION = 'subscription', // expiry / billing / cancel — reason disambiguates

  // engagement (engine-driven: candidate → filter → rank → schedule → send)
  DAILY_LEARNING = 'daily_learning',
  STREAK_AT_RISK = 'streak_at_risk',
  STREAK_BROKEN = 'streak_broken',
  STREAK_EXTENDED = 'streak_extended',
  STREAK_MILESTONE = 'streak_milestone',
  COURSE_CONTINUATION = 'course_continuation',
  ABANDONED_LESSON = 'abandoned_lesson',
  ABANDONED_QUIZ = 'abandoned_quiz',
  QUIZ_PERFORMANCE = 'quiz_performance',
  REENGAGEMENT = 'reengagement',

  // study pushes (services/notifications/studyPushes.ts) — values double as the
  // app's tap-routing `data.type`
  ASSIGNMENT = 'assignment',
  QUIZ_REVIEW = 'review',
  QUIZ_RESULT = 'quiz_result',
  QUIZ_UNFINISHED = 'quiz',
  QUESTION_OF_THE_DAY = 'qotd',
  STUDY_SESSION = 'study_session',

  // XP economy pushes (services/xp/xpPushes.ts) — values double as the app's
  // tap-routing `data.type`; `data.route` carries the screen.
  LEAGUE = 'league',
  XP_SHOP = 'shop',
  XP_PROGRESS = 'xp',
  XP_STREAK = 'streak'
}

/** Internal reason a notification exists (analytics + debugging). Spec Phase 51. */
export enum NotificationReason {
  DAILY_LEARNING_HABIT = 'DAILY_LEARNING_HABIT',
  STREAK_AT_RISK = 'STREAK_AT_RISK',
  STREAK_LAST_CHANCE = 'STREAK_LAST_CHANCE',
  STREAK_BROKEN = 'STREAK_BROKEN',
  STREAK_EXTENDED = 'STREAK_EXTENDED',
  STREAK_MILESTONE = 'STREAK_MILESTONE',
  COURSE_CONTINUATION = 'COURSE_CONTINUATION',
  ABANDONED_LESSON = 'ABANDONED_LESSON',
  ABANDONED_QUIZ = 'ABANDONED_QUIZ',
  QUIZ_HIGH_SCORE = 'QUIZ_HIGH_SCORE',
  QUIZ_IMPROVED = 'QUIZ_IMPROVED',
  QUIZ_LOW_SCORE = 'QUIZ_LOW_SCORE',
  REENGAGEMENT_UNFINISHED = 'REENGAGEMENT_UNFINISHED',
  REENGAGEMENT_HABIT = 'REENGAGEMENT_HABIT',
  REENGAGEMENT_FINAL = 'REENGAGEMENT_FINAL',
  // "Bring them back" rules (services/notifications/comebackRules.ts)
  COMEBACK_COURSE = 'COMEBACK_COURSE',
  COMEBACK_LEVEL_CLOSE = 'COMEBACK_LEVEL_CLOSE',
  COMEBACK_WEEKLY_RECAP = 'COMEBACK_WEEKLY_RECAP',
  COMEBACK_FRESH_WEEK = 'COMEBACK_FRESH_WEEK',
  COMEBACK_LEADERBOARD_PASSED = 'COMEBACK_LEADERBOARD_PASSED',
  COMEBACK_WE_MISS_YOU = 'COMEBACK_WE_MISS_YOU',
  WELCOME_PRO = 'WELCOME_PRO',
  LIMIT_WARNING = 'LIMIT_WARNING',
  LIMIT_REACHED = 'LIMIT_REACHED',
  XP_EARNED = 'XP_EARNED',
  LEVEL_UP = 'LEVEL_UP',
  COURSE_READY = 'COURSE_READY',
  QUIZ_READY = 'QUIZ_READY',
  QUIZ_PARTICIPANT_SUBMITTED = 'QUIZ_PARTICIPANT_SUBMITTED',
  SUBSCRIPTION_EXPIRING = 'SUBSCRIPTION_EXPIRING',
  SUBSCRIPTION_EXPIRED = 'SUBSCRIPTION_EXPIRED',
  SUBSCRIPTION_BILLING = 'SUBSCRIPTION_BILLING',
  SUBSCRIPTION_CANCELLED = 'SUBSCRIPTION_CANCELLED',
  // Study pushes (services/notifications/studyPushes.ts)
  ASSIGNMENT_NEW = 'ASSIGNMENT_NEW',
  ASSIGNMENT_DUE = 'ASSIGNMENT_DUE',
  ASSIGNMENT_GRADED = 'ASSIGNMENT_GRADED',
  QUIZ_REVIEW_DUE = 'QUIZ_REVIEW_DUE',
  QUIZ_UNFINISHED = 'QUIZ_UNFINISHED',
  LIVE_QUIZ_RESULT = 'LIVE_QUIZ_RESULT',
  QUESTION_OF_THE_DAY = 'QUESTION_OF_THE_DAY',
  CHALLENGE_TAKEN = 'CHALLENGE_TAKEN',
  EXAM_COUNTDOWN = 'EXAM_COUNTDOWN',
  // XP economy (services/xp/xpPushes.ts)
  LEAGUE_NEW_WEEK = 'LEAGUE_NEW_WEEK',
  LEAGUE_PASSED = 'LEAGUE_PASSED',
  LEAGUE_OUT_OF_PROMOTION = 'LEAGUE_OUT_OF_PROMOTION',
  LEAGUE_RELEGATION_ZONE = 'LEAGUE_RELEGATION_ZONE',
  LEAGUE_3H_LEFT = 'LEAGUE_3H_LEFT',
  LEAGUE_1H_LEFT = 'LEAGUE_1H_LEFT',
  LEAGUE_PROMOTED = 'LEAGUE_PROMOTED',
  LEAGUE_RELEGATED = 'LEAGUE_RELEGATED',
  LEAGUE_STAYED = 'LEAGUE_STAYED',
  XP_DOUBLE_UNUSED = 'XP_DOUBLE_UNUSED',
  XP_NEAR_LEVEL = 'XP_NEAR_LEVEL',
  COINS_FREEZE_AFFORDABLE = 'COINS_FREEZE_AFFORDABLE',
  COINS_PRO_PASS_AFFORDABLE = 'COINS_PRO_PASS_AFFORDABLE',
  PRO_PASS_ENDING = 'PRO_PASS_ENDING',
  PRO_PASS_ENDED = 'PRO_PASS_ENDED',
  STREAK_MILESTONE_COINS = 'STREAK_MILESTONE_COINS'
}

/** Full notification lifecycle. Spec Phase 23/24. */
export enum NotificationStatus {
  CREATED = 'created',
  QUEUED = 'queued',
  SENT = 'sent',
  DELIVERED = 'delivered',
  FAILED = 'failed',
  OPENED = 'opened',
  DISMISSED = 'dismissed',
  CONVERTED = 'converted',
  SUPPRESSED = 'suppressed' // eligibility-filtered; not sent
}

/** Learner activity events — the personalization signal source. Spec Phase 4. */
export enum ActivityEventType {
  APP_OPENED = 'APP_OPENED',
  COURSE_CREATED = 'COURSE_CREATED',
  COURSE_STARTED = 'COURSE_STARTED',
  COURSE_LESSON_STARTED = 'COURSE_LESSON_STARTED',
  COURSE_LESSON_COMPLETED = 'COURSE_LESSON_COMPLETED',
  SUBTOPIC_COMPLETED = 'SUBTOPIC_COMPLETED',
  COURSE_MODULE_COMPLETED = 'COURSE_MODULE_COMPLETED',
  COURSE_COMPLETED = 'COURSE_COMPLETED',
  QUIZ_CREATED = 'QUIZ_CREATED',
  QUIZ_STARTED = 'QUIZ_STARTED',
  QUIZ_COMPLETED = 'QUIZ_COMPLETED',
  QUIZ_ABANDONED = 'QUIZ_ABANDONED',
  AI_TEACHER_USED = 'AI_TEACHER_USED',
  LEARNING_SESSION_STARTED = 'LEARNING_SESSION_STARTED',
  LEARNING_SESSION_COMPLETED = 'LEARNING_SESSION_COMPLETED',
  NOTIFICATION_SENT = 'NOTIFICATION_SENT',
  NOTIFICATION_OPENED = 'NOTIFICATION_OPENED',
  NOTIFICATION_CONVERTED = 'NOTIFICATION_CONVERTED'
}

/** Streak lifecycle status (derived, may be persisted). Spec Phase 5/38. */
export enum StreakStatus {
  ACTIVE = 'ACTIVE',
  AT_RISK = 'AT_RISK',
  PROTECTED = 'PROTECTED', // freeze would cover a miss
  BROKEN = 'BROKEN'
}

// ─── Category → preference flag (eligibility uses this) ───────────────────────

/** Maps a notification type to the NotificationPreference flag that gates it. */
export type PreferenceFlag =
  | 'enabled' // global kill-switch
  | 'learningReminders'
  | 'courseReminders'
  | 'quizReminders'
  | 'streakReminders'
  | 'milestones'
  | 'reengagement';

export const TYPE_TO_PREFERENCE: Partial<Record<NotificationType, PreferenceFlag>> = {
  [NotificationType.DAILY_LEARNING]: 'learningReminders',
  [NotificationType.COURSE_CONTINUATION]: 'courseReminders',
  [NotificationType.ABANDONED_LESSON]: 'courseReminders',
  [NotificationType.ABANDONED_QUIZ]: 'quizReminders',
  [NotificationType.QUIZ_PERFORMANCE]: 'quizReminders',
  [NotificationType.STREAK_AT_RISK]: 'streakReminders',
  [NotificationType.STREAK_BROKEN]: 'streakReminders',
  [NotificationType.STREAK_EXTENDED]: 'streakReminders',
  [NotificationType.STREAK_MILESTONE]: 'milestones',
  [NotificationType.REENGAGEMENT]: 'reengagement',
  [NotificationType.WELCOME_PRO]: 'enabled',
  [NotificationType.LIMIT_WARNING]: 'enabled',
  [NotificationType.LIMIT_REACHED]: 'enabled',
  [NotificationType.XP_EARNED]: 'enabled',
  [NotificationType.LEVEL_UP]: 'enabled',
  [NotificationType.COURSE_READY]: 'courseReminders',
  [NotificationType.QUIZ_READY]: 'quizReminders',
  [NotificationType.TOPICS_READY]: 'courseReminders',
  [NotificationType.LESSON_READY]: 'courseReminders',
  [NotificationType.CHAT_REPLY]: 'enabled',
  [NotificationType.QUIZ_PARTICIPANT]: 'quizReminders',
  [NotificationType.SUBSCRIPTION]: 'enabled'
};

// ─── Central tunable config (spec Phase 6/13/18/37) ───────────────────────────

/**
 * ONE place to tune notification behavior. No magic numbers scattered across
 * controllers. Milestones, caps, quiet hours, timing windows, ladder.
 */
export const NOTIFICATION_CONFIG = {
  /** Streak milestones worth celebrating. Spec Phase 6. */
  // Push-worthy ladder; past 365, every 100 days (see isStreakMilestone).
  milestones: [3, 7, 14, 30, 50, 100, 365],

  /** Frequency protection defaults (spec Phase 13). Per-user overridable via prefs. */
  // Cap raised 3 → 20 (product decision, Sep 2026): 3/day was choking the
  // personalized engine — a learner with a streak nudge, daily nudge, and one
  // course/quiz event was already full. 20 keeps spam impossible while letting
  // the engine actually personalize.
  defaultMaxPerDay: 20,
  defaultMinHoursBetween: 3,
  defaultQuietHoursStart: 22, // 22:00 local
  defaultQuietHoursEnd: 8, // 08:00 local

  /** Streak-at-risk evening "last chance" window. Spec Phase 18. */
  streakAtRiskLocalHour: 20, // user-local hour to fire the at-risk reminder
  /** Late-evening last call (only if still not done; must be before quiet hours). */
  streakLastChanceLocalHour: 21,
  /** Minimum gap between the at-risk nudge and the last call. */
  streakLastChanceMinGapMinutes: 45,

  /** Daily learning reminder: fire within ±90min of the learned preferred hour. */
  dailyWindowMinutes: 90,

  /** Re-engagement ladder (days since last learning). Spec Phase 37. */
  reengagementLadderDays: [1, 2, 3, 5, 7] as const,
  reengagementMaxDay: 7, // after this, stop normal reminders (protect permission)

  /** Abandoned-work delays (spec Phase 9D/9E — "introduce a reasonable delay"). */
  abandonedLessonDelayMinutes: 60,
  abandonedQuizDelayMinutes: 120,
  courseContinuationMinDaysSinceOpen: 2,

  /** Scheduler. */
  schedulerTickMinutes: 15, // engine evaluation cadence
  schedulerBatchSize: 500, // users processed per tick (pagination)

  /** Delivery / provider. */
  maxDevicesPerUser: 5,
  receiptBatchSize: 100,
  receiptFetchDelayMs: 500,
  sendRetryMax: 2,
  sendRetryBackoffMs: 2000,

  /** Quiz-performance thresholds. */
  quizHighScorePct: 80,
  quizLowScorePct: 50,
  quizImprovementPoints: 10
} as const;

/** Is a streak length a celebration-worthy milestone? */
export function isStreakMilestone(streak: number): boolean {
  // `.some` (not `.includes`) — `milestones` is a readonly literal tuple from
  // `as const`, and `.includes` would narrow the arg to the union of literals.
  if (NOTIFICATION_CONFIG.milestones.some((m) => m === streak)) return true;
  // Past the last configured milestone, celebrate every 100 days.
  const last = NOTIFICATION_CONFIG.milestones[NOTIFICATION_CONFIG.milestones.length - 1];
  return streak > last && streak % 100 === 0;
}

/** The next milestone strictly greater than `streak`, or null. */
export function nextStreakMilestone(streak: number): number | null {
  for (const m of NOTIFICATION_CONFIG.milestones) {
    if (m > streak) return m;
  }
  if (streak > (NOTIFICATION_CONFIG.milestones.at(-1) ?? Infinity)) {
    return Math.ceil((streak + 1) / 100) * 100;
  }
  return null;
}

/** Days from current streak to next milestone (0 if today is a milestone). */
export function daysToNextMilestone(streak: number): number | null {
  const next = nextStreakMilestone(streak);
  return next === null ? null : Math.max(0, next - streak);
}

/** Deterministic idempotency key: userId + reason + localDate + entityId. Spec Phase 39. */
export function idempotencyKey(
  userId: string,
  reason: NotificationReason | string,
  localDate: string,
  entityId?: string
): string {
  return [userId, reason, localDate, entityId ?? 'none'].join(':');
}

// ─── Re-engagement group ("bring them back") ─────────────────────────────────

/**
 * Every reason that counts as a re-engagement push. At most ONE of these goes
 * out per user per local day (streak messages are separate and unaffected).
 */
export const REENGAGEMENT_GROUP_REASONS: ReadonlySet<string> = new Set<string>([
  NotificationReason.REENGAGEMENT_UNFINISHED,
  NotificationReason.REENGAGEMENT_HABIT,
  NotificationReason.REENGAGEMENT_FINAL,
  NotificationReason.COURSE_CONTINUATION,
  NotificationReason.COMEBACK_COURSE,
  NotificationReason.COMEBACK_LEVEL_CLOSE,
  NotificationReason.COMEBACK_WEEKLY_RECAP,
  NotificationReason.COMEBACK_FRESH_WEEK,
  NotificationReason.COMEBACK_LEADERBOARD_PASSED,
  NotificationReason.COMEBACK_WE_MISS_YOU,
  NotificationReason.QUIZ_REVIEW_DUE,
  NotificationReason.QUIZ_UNFINISHED,
  NotificationReason.QUESTION_OF_THE_DAY,
  NotificationReason.EXAM_COUNTDOWN
]);

/**
 * Keep only the first (highest-ranked) re-engagement candidate in an already
 * ranked list; everything else passes through untouched. Pure.
 */
export function limitReengagementToOne<T extends { reason: string }>(ranked: T[]): T[] {
  let seen = false;
  return ranked.filter((c) => {
    if (!REENGAGEMENT_GROUP_REASONS.has(c.reason)) return true;
    if (seen) return false;
    seen = true;
    return true;
  });
}
