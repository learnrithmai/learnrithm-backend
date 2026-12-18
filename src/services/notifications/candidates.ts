/**
 * services/notifications/candidates.ts
 *
 * Candidate generation (spec Phase 10/15/52).
 *
 * Given a built NotificationContext, produce the set of notification
 * candidates worth considering. Each generator inspects one signal and
 * returns 0..1 candidates; `generateCandidates` runs them all, flattens the
 * survivors, and hands them downstream. The eligibility gate + ranker do the
 * filtering from there.
 *
 * Design rules:
 *  - Generators are ISOLATED: a DB error or missing template inside one never
 *    starves another. `generateCandidates` wraps each call in a catch.
 *  - Generators never throw synchronously; DB-touching ones are async and
 *    best-effort. The orchestrator already wraps the whole pipeline, but
 *    per-generator isolation keeps partial failures meaningful.
 *  - Each candidate carries its template entry's base `priority`; the ranker
 *    may override via `score`. Rendering goes through `pickVariant` so the
 *    selector's novelty logic is the single source for copy choice.
 *  - `scheduledFor` defaults to `ctx.now`; only delayed where the spec demands
 *    a deliberate wait (streak-at-risk evening window, abandoned-quiz grace).
 *
 * Owned file. Imports contracts — does not redefine them.
 */

import prisma from '@/config/db/prisma';
import {
  NotificationReason,
  NotificationType,
  NOTIFICATION_CONFIG,
  StreakStatus,
  daysToNextMilestone,
  isStreakMilestone,
  nextStreakMilestone
} from '@/notifications/constants';
import type {
  NotificationCandidate,
  NotificationContext,
  NotificationTemplateEntry,
  TemplateVars
} from '@/notifications/types';
import { pickVariant } from '@/notifications/templates/select';
import { DAILY_TEMPLATES } from '@/notifications/templates/daily';
import { STREAK_TEMPLATES } from '@/notifications/templates/streak';
import { COURSE_TEMPLATES } from '@/notifications/templates/course';
import { LESSON_TEMPLATES } from '@/notifications/templates/lesson';
import { QUIZ_TEMPLATES } from '@/notifications/templates/quiz';
import { QUIZ_PERFORMANCE_TEMPLATES } from '@/notifications/templates/quizPerformance';
import { MILESTONE_TEMPLATES } from '@/notifications/templates/milestone';
import { REENGAGEMENT_TEMPLATES } from '@/notifications/templates/reengagement';
import { localDayString } from '@/utils/streakEngine';
import { COMEBACK_TEMPLATES } from '@/notifications/templates/comeback';
import { comebackCandidate } from '@/services/notifications/comebackRules';

// ─── Constants ────────────────────────────────────────────────────────────────

const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;

/**
 * Aggregated template registry, searched by reason.
 *
 * `MILESTONE_TEMPLATES` is the single source of streak-milestone copy (tiered
 * to the milestone ladder); STREAK_TEMPLATES no longer carries a duplicate
 * entry — the old duplicate's tier gates sat between actual milestones.
 */
const ALL_TEMPLATES: NotificationTemplateEntry[] = [
  ...MILESTONE_TEMPLATES,
  ...DAILY_TEMPLATES,
  ...STREAK_TEMPLATES,
  ...COURSE_TEMPLATES,
  ...LESSON_TEMPLATES,
  ...QUIZ_TEMPLATES,
  ...QUIZ_PERFORMANCE_TEMPLATES,
  ...REENGAGEMENT_TEMPLATES,
  ...COMEBACK_TEMPLATES
];

/** Find the first template entry whose reason matches. Undefined if none. */
export function findEntry(
  reason: NotificationReason
): NotificationTemplateEntry | undefined {
  return ALL_TEMPLATES.find((e) => e.reason === reason);
}

// ─── Deep link builder ────────────────────────────────────────────────────────

/**
 * Build a `learnrithm://` deep link for a notification type.
 *
 * Paths (spec): /dashboard, /streak, /pricing, /course/{id},
 * /course/{id}/lesson/{topicId}, /quiz/{id}, /quiz-result/{resultId}.
 *
 * Falls back to the dashboard when a required id is missing, so a candidate
 * never produces an un-routable link.
 */
export function buildDeepLink(
  type: NotificationType,
  entityId?: string,
  extra?: { topicId?: string; resultId?: string }
): string {
  const SCHEME = 'learnrithm://';
  switch (type) {
    case NotificationType.DAILY_LEARNING:
    case NotificationType.REENGAGEMENT:
    case NotificationType.WELCOME_PRO:
    case NotificationType.XP_EARNED:
    case NotificationType.LEVEL_UP:
    case NotificationType.LIMIT_WARNING:
    case NotificationType.LIMIT_REACHED:
      return `${SCHEME}dashboard`;

    case NotificationType.STREAK_AT_RISK:
    case NotificationType.STREAK_BROKEN:
    case NotificationType.STREAK_EXTENDED:
    case NotificationType.STREAK_MILESTONE:
      return `${SCHEME}streak`;

    case NotificationType.SUBSCRIPTION:
      return `${SCHEME}pricing`;

    case NotificationType.COURSE_CONTINUATION:
    case NotificationType.COURSE_READY:
      return entityId ? `${SCHEME}course/${entityId}` : `${SCHEME}dashboard`;

    case NotificationType.ABANDONED_LESSON: {
      const courseId = entityId;
      const topicId = extra?.topicId;
      if (courseId && topicId) {
        return `${SCHEME}course/${courseId}/lesson/${topicId}`;
      }
      return courseId ? `${SCHEME}course/${courseId}` : `${SCHEME}dashboard`;
    }

    case NotificationType.ABANDONED_QUIZ:
    case NotificationType.QUIZ_READY:
      return entityId ? `${SCHEME}quiz/${entityId}` : `${SCHEME}dashboard`;

    case NotificationType.QUIZ_PARTICIPANT:
      // The owner's leaderboard view lives on the group-quiz screen.
      return `${SCHEME}quiz/group`;

    case NotificationType.QUIZ_PERFORMANCE: {
      const resultId = extra?.resultId ?? entityId;
      return resultId ? `${SCHEME}quiz-result/${resultId}` : `${SCHEME}dashboard`;
    }

    default:
      return `${SCHEME}dashboard`;
  }
}

// ─── Shared rendering / var helpers ───────────────────────────────────────────

/** Derive the TemplateVars available from the context. */
function baseVars(ctx: NotificationContext): TemplateVars {
  return {
    streak: ctx.currentStreak,
    longestStreak: ctx.longestStreak,
    nextMilestone: nextStreakMilestone(ctx.currentStreak) ?? undefined,
    daysAway: daysToNextMilestone(ctx.currentStreak) ?? undefined,
    courseName: ctx.activeCourseName,
    quizName: ctx.activeQuizName,
    subject: ctx.activeQuizName,
    preferredHour: ctx.preferredLearningHour
  };
}

interface BuildCandidateOptions {
  entityId?: string;
  entityType?: string;
  scheduledFor?: Date;
  deepLink?: string;
}

/**
 * Render `entry` via `pickVariant` and stamp a NotificationCandidate.
 *
 * Per the engine contract, variant novelty currently keys off
 * `ctx.recentNotificationReasons` (reason-level signal carried in the context).
 * The pickVariant selector treats the array as the "recently used" set, so a
 * richer template-id signal can be layered in later without changing the shape.
 */
function buildCandidate(
  entry: NotificationTemplateEntry,
  ctx: NotificationContext,
  vars: TemplateVars,
  opts: BuildCandidateOptions
): NotificationCandidate {
  const { templateId, rendered } = pickVariant(
    entry,
    ctx.recentNotificationReasons || [],
    vars,
    ctx.userId && ctx.localDate ? { userId: ctx.userId, localDate: ctx.localDate } : undefined
  );
  return {
    type: entry.type,
    reason: entry.reason,
    priority: entry.priority,
    title: rendered.title,
    body: rendered.body,
    scheduledFor: opts.scheduledFor ?? ctx.now,
    deepLink: opts.deepLink,
    entityId: opts.entityId,
    entityType: opts.entityType,
    templateId
  };
}

/**
 * Build a one-off candidate for an immediate (event-driven) notification —
 * e.g. STREAK_EXTENDED the moment a learner logs today's session. Renders
 * through the same template + variant machinery as scheduled candidates so
 * immediate sends share the engine's voice, and carry the same shape so
 * sendCandidate's idempotency/dedup logging applies.
 */
export function buildImmediateCandidate(
  reason: NotificationReason,
  ctx: NotificationContext,
  extraVars: Partial<TemplateVars> = {},
  opts: BuildCandidateOptions = {}
): NotificationCandidate | undefined {
  const entry = findEntry(reason);
  if (!entry) return undefined;
  const candidate = buildCandidate(entry, ctx, { ...baseVars(ctx), ...extraVars }, {
    entityType: opts.entityType,
    entityId: opts.entityId,
    scheduledFor: ctx.now,
    deepLink: opts.deepLink ?? buildDeepLink(entry.type, opts.entityId)
  });
  return candidate;
}

// ─── Orchestration ────────────────────────────────────────────────────────────

/**
 * Run every generator and flatten the survivors into one array.
 *
 * Each generator is awaited with its own catch so one failure (DB outage,
 * missing template) cannot silence the others. Order is fixed and meaningful:
 * more specific / higher-signal generators run first, giving the ranker a
 * stable pre-sort before priority is applied.
 */
export async function generateCandidates(
  ctx: NotificationContext
): Promise<NotificationCandidate[]> {
  const generators: Array<
    (ctx: NotificationContext) => Promise<NotificationCandidate | undefined>
  > = [
    streakBrokenCandidate,
    streakAtRiskCandidate,
    milestoneCandidate,
    dailyCandidate,
    // comebackCandidate supersedes courseContinuationCandidate (it carries the
    // per-course 3-day cap and "lesson N is next" copy).
    comebackCandidate,
    // abandonedQuizCandidate retired: studyPushes.ts sends the unfinished-quiz
    // push with real progress ("question 7 of 10 · 4 min left").
    reengagementCandidate
  ];

  const results = await Promise.all(
    generators.map(async (g) => {
      try {
        return await g(ctx);
      } catch (err) {
        // Isolated: log-and-swallow. A misbehaving generator is not allowed to
        // take the rest of the candidate set with it.
        console.warn('[candidates] generator failed', g.name, err);
        return undefined;
      }
    })
  );

  // A template returns an empty title when it has no real data to say
  // anything specific — that candidate is dropped rather than sent generic.
  return results.filter(
    (c): c is NotificationCandidate => c !== undefined && Boolean(c.title)
  );
}

// ─── Generators ───────────────────────────────────────────────────────────────

/**
 * Daily learning nudge.
 *
 * Suppressed when the user has already learned today in their timezone — the
 * streak day already has activity, so a nudge is noise. When an active course
 * exists, the deep link drops them straight into it; otherwise the dashboard.
 */
export async function dailyCandidate(
  ctx: NotificationContext
): Promise<NotificationCandidate | undefined> {
  if (ctx.lastLearningAt) {
    const lastLearningDay = localDayString(ctx.lastLearningAt, ctx.timezone);
    if (lastLearningDay === ctx.localDate) return undefined;
  }

  const entry = findEntry(NotificationReason.DAILY_LEARNING_HABIT);
  if (!entry) return undefined;

  return buildCandidate(entry, ctx, baseVars(ctx), {
    entityId: ctx.activeCourseId,
    entityType: ctx.activeCourseId ? 'course' : undefined,
    deepLink: ctx.activeCourseId
      ? buildDeepLink(NotificationType.COURSE_CONTINUATION, ctx.activeCourseId)
      : buildDeepLink(NotificationType.DAILY_LEARNING)
  });
}

/**
 * Streak-broken notice (restore window open).
 *
 * Fires when the streak actually broke and the user is still inside the
 * 48h restore window — previously breaks were completely silent (the
 * BROKEN status existed but nothing used it), so learners found out from
 * the dashboard with no chance to restore. The streak var carried here is
 * the length the streak HAD reached (it has already reset in UserProgress).
 * Daily dedup means this lands at most once a day for the two window days.
 */
export async function streakBrokenCandidate(
  ctx: NotificationContext
): Promise<NotificationCandidate | undefined> {
  if (ctx.streakStatus !== StreakStatus.BROKEN) return undefined;

  const entry = findEntry(NotificationReason.STREAK_BROKEN);
  if (!entry) return undefined;

  // The broken length lives in UserProgress.lastBrokenStreak — surfaced on
  // the context as longestStreak fallback when unavailable; the immediate
  // send path (advance site) passes it explicitly as `streak`.
  const vars: TemplateVars = { ...baseVars(ctx) };
  if (typeof ctx.longestStreak === 'number' && !vars.streak) {
    vars.streak = ctx.longestStreak;
  }

  return buildCandidate(entry, ctx, vars, {
    entityType: 'streak',
    deepLink: buildDeepLink(NotificationType.STREAK_BROKEN)
  });
}

/**
 * Streak-at-risk "last chance" nudge.
 *
 * Only when the streak is actually AT_RISK. Scheduled for the configured
 * evening local hour (NOTIFICATION_CONFIG.streakAtRiskLocalHour) when the user
 * is still earlier in their day, so it lands as a same-day closing window
 * rather than the moment the risk was detected.
 */
export async function streakAtRiskCandidate(
  ctx: NotificationContext
): Promise<NotificationCandidate | undefined> {
  if (ctx.streakStatus !== StreakStatus.AT_RISK) return undefined;

  const entry = findEntry(NotificationReason.STREAK_AT_RISK);
  if (!entry) return undefined;

  return buildCandidate(entry, ctx, baseVars(ctx), {
    entityType: 'streak',
    scheduledFor: scheduleForStreakAtRiskWindow(ctx),
    deepLink: buildDeepLink(NotificationType.STREAK_AT_RISK)
  });
}

/**
 * Push the scheduled instant to the configured streak-at-risk local hour when
 * the user is earlier in their day.
 *
 * `ctx.localHour` is the local hour at `ctx.now`; adding the delta in hours
 * shifts the instant so its local hour lands on the target. DST edges are
 * tolerated — exact local-time math is recomputed at send via Intl. Past the
 * target hour (or at/after it), the candidate fires immediately.
 */
function scheduleForStreakAtRiskWindow(ctx: NotificationContext): Date {
  const target = NOTIFICATION_CONFIG.streakAtRiskLocalHour;
  if (ctx.localHour < target) {
    return new Date(ctx.now.getTime() + (target - ctx.localHour) * MS_PER_HOUR);
  }
  return ctx.now;
}

/**
 * Course continuation nudge.
 *
 * DB-backed: the most recent unfinished UserCourse (no completedAt), ordered
 * by lastAccessed desc. Suppressed unless it was last opened at least
 * `courseContinuationMinDaysSinceOpen` days ago — a course touched an hour ago
 * does not need a nudge. The Course title is a separate lookup (the Mongo
 * schema has no UserCourse→Course relation), resolved best-effort.
 */
export async function courseContinuationCandidate(
  ctx: NotificationContext
): Promise<NotificationCandidate | undefined> {
  const userCourse = await prisma.userCourse.findFirst({
    where: { userId: ctx.userId, completedAt: null, lastAccessed: { not: null } },
    orderBy: { lastAccessed: 'desc' },
    select: { id: true, courseId: true, lastAccessed: true, progress: true }
  });
  if (!userCourse || !userCourse.lastAccessed) return undefined;

  const daysSinceOpen =
    (ctx.now.getTime() - userCourse.lastAccessed.getTime()) / MS_PER_DAY;
  if (daysSinceOpen < NOTIFICATION_CONFIG.courseContinuationMinDaysSinceOpen) {
    return undefined;
  }

  const entry = findEntry(NotificationReason.COURSE_CONTINUATION);
  if (!entry) return undefined;

  // Title is best-effort — a missing course row degrades the copy gracefully
  // (the template variants fall back to a non-specific line), never blocks it.
  let courseName: string | undefined;
  try {
    const course = await prisma.course.findUnique({
      where: { id: userCourse.courseId },
      select: { title: true, mainTopic: true }
    });
    courseName = course?.title || course?.mainTopic || undefined;
  } catch {
    /* best-effort */
  }

  const vars: TemplateVars = { ...baseVars(ctx), courseName };

  return buildCandidate(entry, ctx, vars, {
    entityId: userCourse.courseId,
    entityType: 'course',
    deepLink: buildDeepLink(
      NotificationType.COURSE_CONTINUATION,
      userCourse.courseId
    )
  });
}

/**
 * Abandoned quiz nudge.
 *
 * DB-backed: the most recent QuizResult with completed=false, ordered by
 * createdAt desc. Scheduled for `abandonedQuizDelayMinutes` after the quiz was
 * started — a quiz abandoned five minutes ago should not nag immediately. Past
 * that grace window, the instant is in the past and the sender fires now.
 */
export async function abandonedQuizCandidate(
  ctx: NotificationContext
): Promise<NotificationCandidate | undefined> {
  const quizResult = await prisma.quizResult.findFirst({
    where: { userId: ctx.userId, completed: false },
    orderBy: { createdAt: 'desc' },
    select: { id: true, topic: true, createdAt: true }
  });
  if (!quizResult) return undefined;

  const entry = findEntry(NotificationReason.ABANDONED_QUIZ);
  if (!entry) return undefined;

  // QuizResult has no name field; `topic` is the closest human label and is
  // used for both quizName and subject so variants can lean on either.
  const vars: TemplateVars = {
    ...baseVars(ctx),
    quizName: quizResult.topic,
    subject: quizResult.topic
  };

  const delayedUntil = new Date(
    quizResult.createdAt.getTime() +
      NOTIFICATION_CONFIG.abandonedQuizDelayMinutes * MS_PER_MINUTE
  );

  return buildCandidate(entry, ctx, vars, {
    entityId: quizResult.id,
    entityType: 'quiz',
    scheduledFor: delayedUntil,
    deepLink: buildDeepLink(NotificationType.ABANDONED_QUIZ, quizResult.id)
  });
}

/**
 * Re-engagement ladder nudge.
 *
 * Stage is chosen from days since the last learning session in the user's TZ:
 *   - day 1–2  → REENGAGEMENT_UNFINISHED (still has work to dangle)
 *   - day 3–5  → REENGAGEMENT_HABIT (routine framing, no specific work)
 *   - day 7    → REENGAGEMENT_FINAL (signals we'll quiet down)
 * Suppressed entirely once the gap exceeds `reengagementMaxDay` — protecting
 * the notification permission matters more than one extra nudge. A user with
 * no learning history (no lastLearningAt) is treated as not-lapsed and skipped.
 */
export async function reengagementCandidate(
  ctx: NotificationContext
): Promise<NotificationCandidate | undefined> {
  const daysInactive = computeDaysInactive(ctx);
  if (daysInactive < 1) return undefined;
  if (daysInactive > NOTIFICATION_CONFIG.reengagementMaxDay) return undefined;

  const reason = reengagementReasonFor(daysInactive);
  const entry = findEntry(reason);
  if (!entry) return undefined;

  const vars: TemplateVars = { ...baseVars(ctx), daysInactive };

  return buildCandidate(entry, ctx, vars, {
    entityId: ctx.activeCourseId,
    entityType: 'reengagement',
    deepLink: ctx.activeCourseId
      ? buildDeepLink(
          NotificationType.COURSE_CONTINUATION,
          ctx.activeCourseId
        )
      : buildDeepLink(NotificationType.REENGAGEMENT)
  });
}

/** Whole calendar days between the last learning day and today (user TZ). */
function computeDaysInactive(ctx: NotificationContext): number {
  if (!ctx.lastLearningAt) return 0;
  const lastDay = localDayString(ctx.lastLearningAt, ctx.timezone);
  if (!lastDay) return 0;
  const a = new Date(lastDay + 'T00:00:00Z').getTime();
  const b = new Date(ctx.localDate + 'T00:00:00Z').getTime();
  if (Number.isNaN(a) || Number.isNaN(b)) return 0;
  return Math.max(0, Math.round((b - a) / MS_PER_DAY));
}

/** Map an inactive day-count onto its ladder stage's reason. */
function reengagementReasonFor(daysInactive: number): NotificationReason {
  const ladder = NOTIFICATION_CONFIG.reengagementLadderDays;
  const finalDay = ladder[ladder.length - 1];
  if (daysInactive >= finalDay) return NotificationReason.REENGAGEMENT_FINAL;
  if (daysInactive >= 3) return NotificationReason.REENGAGEMENT_HABIT;
  return NotificationReason.REENGAGEMENT_UNFINISHED;
}

/**
 * Streak milestone celebration.
 *
 * Only when `currentStreak` is itself a configured milestone (or a 100-day
 * tier past the last configured one). Renders the dedicated milestone copy
 * (tier-scaled), not the generic streak entry.
 */
export async function milestoneCandidate(
  ctx: NotificationContext
): Promise<NotificationCandidate | undefined> {
  if (!isStreakMilestone(ctx.currentStreak)) return undefined;

  const entry = findEntry(NotificationReason.STREAK_MILESTONE);
  if (!entry) return undefined;

  return buildCandidate(entry, ctx, baseVars(ctx), {
    entityType: 'streak',
    deepLink: buildDeepLink(NotificationType.STREAK_MILESTONE)
  });
}
