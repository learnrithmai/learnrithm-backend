/**
 * studyPushes.ts
 *
 * Specific, real-data pushes for assignments and quizzes. Every line of copy
 * is built from the learner's own records (assignment title, subject, due
 * date, score, missed-question count, quiz progress) — when the data a line
 * needs is missing, the push is NOT sent rather than falling back to a
 * generic nudge.
 *
 *   1. New assignment      — transactional, quiet hours defer to the morning
 *   2. Due reminders       — 3 days / 1 day / due day, skipped once submitted
 *   3. Graded              — real score + number of tips
 *   4. Spaced review       — +1 / +3 / +7 days after a quiz with wrong answers
 *   5. Live quiz results   — rank of n when a teacher ends a live session
 *   6. Unfinished quiz     — once, 2–24h after the learner stopped mid-quiz
 *   7. Question of the day — one real question with A–D answer buttons, skipped
 *                            once the learner has been active that day
 *   8. Exam countdown      — days left + what today's planned session covers,
 *                            at the learner's usual hour, skipped once today's
 *                            session is done (daily in the last two weeks,
 *                            every third day before that)
 *
 * Bookkeeping uses the existing NotificationLog (idempotency key per
 * entity + stage), so no schema change. Rules 4 and 6 are re-engagement and
 * share the one-per-local-day cap with the comeback rules
 * (REENGAGEMENT_GROUP_REASONS). Copy rotates per user + local day.
 *
 * Tap payloads (the app routes on these exactly):
 *   assignment  { type: 'assignment', assignmentId }  (+ view: 'results' when graded)
 *   review      { type: 'review', quizResultId, topic }
 *   live result { type: 'quiz_result', resultId }
 *   unfinished  { type: 'quiz', quizId }
 *   qotd        { type: 'qotd', id, options, categoryIdentifier: 'qotd' }
 *   exam        { type: 'study_session', goalType: 'exam', examId, minutes }
 */
import { withHeartbeat } from '@/services/monitoring/heartbeats';
import cron from 'node-cron';
import prisma from '@/config/db/prisma';
import {
  NOTIFICATION_CONFIG,
  NotificationReason,
  NotificationStatus,
  NotificationType,
  REENGAGEMENT_GROUP_REASONS
} from '@/notifications/constants';
import { rotationIndex } from '@/notifications/templates/select';
import { localDayString, localDayStartUtc, localHour } from '@/utils/streakEngine';
import { isInQuietHours } from '@/services/notifications/eligibility';
import { getActiveDevices } from '@/services/deviceService';
import { sendToDevices } from '@/services/expoNotificationService';
import { lastLearningAt } from '@/services/activityService';
import { getQuestionOfTheDay } from '@/services/quiz/questionOfTheDay';
import { getStudyToday } from '@/services/study/studyExams';
import { findUpcomingExams } from '@/services/study/studyStore';

const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;

export const STUDY_PUSH_CONFIG = {
  /** Local send window for scheduled study pushes (end exclusive). */
  windowStartHour: 8,
  windowEndHour: 21,
  /** Default "usual hour" for review pushes when no preferred hour is learned. */
  defaultReviewHour: 9,
  reviewOffsetsDays: [1, 3, 7] as const,
  dueStagesDays: [3, 1, 0] as const,
  newAssignmentLookbackHours: 48,
  unfinishedMinHours: 2,
  unfinishedMaxHours: 24,
  shortTitleMax: 60
} as const;

const SENT_STATUSES = [
  NotificationStatus.SENT,
  NotificationStatus.DELIVERED,
  NotificationStatus.OPENED,
  NotificationStatus.CONVERTED
];

const DONE_ASSIGNMENT_STATUSES = ['submitted', 'graded', 'completed', 'grading'];

type Copy = { title: string; body: string };

// ─── formatting helpers (pure) ───────────────────────────────────────────────

function clean(s: unknown): string {
  return String(s ?? '').replace(/\s+/g, ' ').trim();
}

/** Trim to `max` chars on a word boundary, with an ellipsis when cut. */
export function clip(text: string, max: number = STUDY_PUSH_CONFIG.shortTitleMax): string {
  const t = clean(text).replace(/[.:;,\s]+$/, '');
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const sp = cut.lastIndexOf(' ');
  return (sp > max * 0.5 ? cut.slice(0, sp) : cut).replace(/[.:;,\s]+$/, '') + '…';
}

/** Short assignment label: title → learning objective → first sentence of description. */
export function shortAssignmentTitle(a: {
  title?: string | null;
  learningObjective?: string | null;
  description?: string | null;
}): string {
  const source =
    clean(a.title) ||
    clean(a.learningObjective) ||
    clean(a.description).split(/(?<=[.!?])\s/)[0] ||
    '';
  return source ? clip(source) : '';
}

function dayNum(localDate: string): number {
  return Math.round(Date.parse(`${localDate}T00:00:00Z`) / MS_PER_DAY);
}

/** Whole local days from `from` to `to` in the timezone. */
export function localDayDiff(from: Date, to: Date, tz: string): number {
  return dayNum(localDayString(to, tz)) - dayNum(localDayString(from, tz));
}

/** "today" / "tomorrow" / "Thursday" (within a week) / "Dec 24". */
export function formatDue(due: Date, now: Date, tz: string): string {
  const diff = localDayDiff(now, due, tz);
  if (diff <= 0) return 'today';
  if (diff === 1) return 'tomorrow';
  const opts: Intl.DateTimeFormatOptions =
    diff < 7 ? { weekday: 'long', timeZone: tz } : { month: 'short', day: 'numeric', timeZone: tz };
  try {
    return new Intl.DateTimeFormat('en-US', opts).format(due);
  } catch {
    return new Intl.DateTimeFormat('en-US', { ...opts, timeZone: 'UTC' }).format(due);
  }
}

function pick(variants: Copy[], r: { userId: string; localDate: string }): Copy {
  return variants[rotationIndex(r.userId, r.localDate, variants.length)];
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

// ─── copy (pure, exported for tests) ─────────────────────────────────────────

export interface RotationKey {
  userId: string;
  localDate: string;
}

export function newAssignmentCopy(
  v: { subject: string; short: string; due: string; minutes?: number | null },
  r: RotationKey
): Copy | null {
  if (!v.short || !v.subject) return null;
  const mins = v.minutes && v.minutes > 0 ? ` · about ${v.minutes} min` : '';
  return pick(
    [
      { title: `New ${v.subject} assignment: ${v.short}`, body: `Due ${v.due}${mins}. Tap to see the questions.` },
      { title: `Kito set you a ${v.subject} assignment`, body: `${v.short} · due ${v.due}${mins}` },
      { title: v.short, body: `Your new ${v.subject} assignment is due ${v.due}${mins}.` }
    ],
    r
  );
}

export function dueReminderCopy(
  v: { subject: string; short: string; daysLeft: number; minutes?: number | null },
  r: RotationKey
): Copy | null {
  if (!v.short) return null;
  const subject = v.subject || 'your';
  const when = v.daysLeft <= 0 ? 'due today' : v.daysLeft === 1 ? 'due tomorrow' : `due in ${v.daysLeft} days`;
  const left = v.daysLeft <= 0 ? 'Due today' : v.daysLeft === 1 ? 'Due tomorrow' : `${v.daysLeft} days left`;
  const work = v.minutes && v.minutes > 0 ? `about ${v.minutes} min of work` : '';
  return pick(
    [
      { title: `${left}: ${v.short}`, body: work ? `It's ${work} — knock it out now.` : `Your ${subject} assignment is ${when}.` },
      {
        title: `${subject === 'your' ? 'Your' : subject} assignment ${when}`,
        body: `${v.short}${work ? ` · ${work}` : ''}`
      },
      { title: v.short, body: `${left}${work ? ` · ${work}` : ''}. Finish it while it's fresh.` }
    ],
    r
  );
}

export function gradedCopy(
  v: { short: string; scoreText: string; tips: number; perfect: boolean; target?: string },
  r: RotationKey
): Copy | null {
  if (!v.short || !v.scoreText) return null;
  if (v.perfect) {
    return pick(
      [
        { title: `Full marks: ${v.scoreText}`, body: `You aced ${v.short}. See Kito's notes.` },
        { title: `${v.scoreText} on ${v.short}`, body: `Perfect score — tap to see what you nailed.` }
      ],
      r
    );
  }
  const tipLine =
    v.tips > 0
      ? `Kito left ${plural(v.tips, 'tip')}${v.target ? ` to reach ${v.target}` : ' to push it higher'}.`
      : 'Tap to see what to fix.';
  return pick(
    [
      { title: `You got ${v.scoreText} on ${v.short}`, body: tipLine },
      { title: `${v.short}: graded ${v.scoreText}`, body: tipLine },
      { title: `Your result is in: ${v.scoreText}`, body: `${v.short}. ${tipLine}` }
    ],
    r
  );
}

export function reviewCopy(v: { topic: string; missed: number; dayOffset: number }, r: RotationKey): Copy | null {
  if (!v.topic || v.missed <= 0) return null;
  const mins = Math.max(1, v.missed); // ~1 min per question
  const qs = plural(v.missed, `${v.topic} question`);
  const ago = v.dayOffset === 1 ? 'yesterday' : `${v.dayOffset} days ago`;
  return pick(
    [
      { title: `${qs} to review`, body: `The ones you missed ${ago} are ready. Takes ${mins} min.` },
      { title: `Fix the ${plural(v.missed, 'question')} you missed`, body: `${v.topic} review · ${mins} min. Lock it in before it fades.` },
      { title: `${v.topic} review ready`, body: `${qs} you missed ${v.missed === 1 ? 'is' : 'are'} ready to review. Takes ${mins} min.` }
    ],
    r
  );
}

export function liveResultCopy(
  v: { rank: number; total: number; quizTitle: string; score: number; questions: number },
  r: RotationKey
): Copy | null {
  if (!v.quizTitle || v.rank <= 0 || v.total <= 0) return null;
  const missed = v.questions > 0 && v.score < v.questions;
  const scoreLine = v.questions > 0 ? `${v.score}/${v.questions}` : `${v.score} correct`;
  const tail = missed ? ' See what you missed.' : '';
  return pick(
    [
      { title: `You ranked ${v.rank} of ${v.total} in ${clip(v.quizTitle, 40)}`, body: `Score ${scoreLine}.${tail}` },
      { title: `${clip(v.quizTitle, 40)} results are in`, body: `You placed ${v.rank} of ${v.total} with ${scoreLine}.${tail}` }
    ],
    r
  );
}

export function unfinishedCopy(
  v: { topic: string; at: number; of: number; remainingMin: number },
  r: RotationKey
): Copy | null {
  if (!v.topic || v.at <= 0 || v.of <= 0 || v.at > v.of) return null;
  const left = v.of - v.at + 1;
  return pick(
    [
      { title: `You stopped at question ${v.at} of ${v.of}`, body: `${v.topic} · finish in ${v.remainingMin} min.` },
      { title: `${plural(left, 'question')} left on ${v.topic}`, body: `Pick up at question ${v.at}. About ${v.remainingMin} min.` }
    ],
    r
  );
}

// ─── delivery core ───────────────────────────────────────────────────────────

export interface Recipient {
  userId: string;
  tz: string;
  notificationsEnabled: boolean;
  prefs: {
    enabled?: boolean | null;
    quizReminders?: boolean | null;
    quietHoursEnabled?: boolean | null;
    quietHoursStart?: number | null;
    quietHoursEnd?: number | null;
    preferredLocalHour?: number | null;
  } | null;
}

export async function loadRecipient(userId: string, cache?: Map<string, Recipient | null>): Promise<Recipient | null> {
  if (cache?.has(userId)) return cache.get(userId)!;
  const [user, prefs] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { notificationsEnabled: true, timezone: true } }),
    prisma.notificationPreference.findUnique({ where: { userId } }).catch(() => null)
  ]);
  const r: Recipient | null = user
    ? {
        userId,
        tz: (user as any).timezone || (prefs as any)?.timezone || 'UTC',
        notificationsEnabled: (user as any).notificationsEnabled !== false,
        prefs: (prefs as any) ?? null
      }
    : null;
  cache?.set(userId, r);
  return r;
}

/** Quiet window: the user's own when enabled, otherwise the 22:00–08:00 default. */
export function inQuietHours(r: Recipient, now: Date): boolean {
  const p = r.prefs;
  const start = p?.quietHoursEnabled ? p.quietHoursStart ?? null : NOTIFICATION_CONFIG.defaultQuietHoursStart;
  const end = p?.quietHoursEnabled ? p.quietHoursEnd ?? null : NOTIFICATION_CONFIG.defaultQuietHoursEnd;
  return isInQuietHours(localHour(now, r.tz), start, end);
}

export interface DeliverInput {
  recipient: Recipient;
  type: NotificationType;
  reason: NotificationReason;
  copy: Copy;
  data: Record<string, unknown>;
  idempotencyKey: string;
  entityId: string;
  entityType: string;
  now: Date;
  respectQuietHours: boolean;
  reengagement: boolean;
  quizCategory?: boolean;
}

export type DeliverResult = { sent: boolean; skipped?: string; logId?: string };

export async function deliver(i: DeliverInput): Promise<DeliverResult> {
  const r = i.recipient;
  if (!r.notificationsEnabled || r.prefs?.enabled === false) return { sent: false, skipped: 'disabled' };
  if (i.quizCategory && r.prefs?.quizReminders === false) return { sent: false, skipped: 'category_disabled' };

  const dup = await prisma.notificationLog.findFirst({
    where: { idempotencyKey: i.idempotencyKey, status: { in: SENT_STATUSES } },
    select: { id: true }
  });
  if (dup) return { sent: false, skipped: 'duplicate' };

  if (i.respectQuietHours && inQuietHours(r, i.now)) return { sent: false, skipped: 'quiet_hours' };

  if (i.reengagement) {
    const today = await prisma.notificationLog.count({
      where: {
        userId: r.userId,
        reason: { in: [...REENGAGEMENT_GROUP_REASONS] },
        status: { in: SENT_STATUSES },
        createdAt: { gte: localDayStartUtc(i.now, r.tz) }
      }
    });
    if (today > 0) return { sent: false, skipped: 'reengagement_cap' };
  }

  const devices = ((await getActiveDevices(r.userId)) ?? []) as Array<{ id: string; pushToken: string }>;
  const tokens = devices.map((d) => d?.pushToken).filter((t): t is string => Boolean(t));
  if (tokens.length === 0) return { sent: false, skipped: 'no_device' };

  const log = await prisma.notificationLog.create({
    data: {
      userId: r.userId,
      type: i.type,
      reason: i.reason,
      title: i.copy.title,
      body: i.copy.body,
      status: NotificationStatus.QUEUED,
      scheduledFor: i.now,
      idempotencyKey: i.idempotencyKey,
      entityId: i.entityId,
      entityType: i.entityType,
      data: i.data as any
    }
  });

  try {
    const { results } = await sendToDevices(tokens, i.copy.title, i.copy.body, {
      ...i.data,
      notificationId: log.id
    });
    const ok = results.find((x) => x?.success);
    await prisma.notificationLog.update({
      where: { id: log.id },
      data: ok
        ? { status: NotificationStatus.SENT, provider: 'expo', providerTicketId: ok.providerTicketId ?? null, sentAt: new Date() }
        : {
            status: NotificationStatus.FAILED,
            provider: 'expo',
            errorMessage: results.map((x) => x?.errorMessage).filter(Boolean)[0] ?? 'send_failed'
          }
    });
    return { sent: Boolean(ok), logId: log.id, skipped: ok ? undefined : 'send_failed' };
  } catch (err) {
    await prisma.notificationLog
      .update({ where: { id: log.id }, data: { status: NotificationStatus.FAILED, errorMessage: String(err) } })
      .catch(() => {});
    return { sent: false, logId: log.id, skipped: 'send_failed' };
  }
}

// ─── 1. new assignment ───────────────────────────────────────────────────────

type AssignmentRow = {
  id: string;
  userId: string;
  title?: string | null;
  description?: string | null;
  learningObjective?: string | null;
  courseSubject?: string | null;
  courseName?: string | null;
  dueDate: Date;
  estimatedMinutes?: number | null;
  status?: string | null;
};

const ASSIGNMENT_SELECT = {
  id: true,
  userId: true,
  title: true,
  description: true,
  learningObjective: true,
  courseSubject: true,
  courseName: true,
  dueDate: true,
  estimatedMinutes: true,
  status: true
} as const;

function subjectOf(a: AssignmentRow): string {
  return clip(clean(a.courseSubject) || clean(a.courseName), 30);
}

async function sendNewAssignment(a: AssignmentRow, now: Date, cache?: Map<string, Recipient | null>): Promise<DeliverResult> {
  if (DONE_ASSIGNMENT_STATUSES.includes(String(a.status))) return { sent: false, skipped: 'already_done' };
  if (a.dueDate.getTime() < now.getTime()) return { sent: false, skipped: 'past_due' };
  const r = await loadRecipient(a.userId, cache);
  if (!r) return { sent: false, skipped: 'no_user' };
  const copy = newAssignmentCopy(
    { subject: subjectOf(a), short: shortAssignmentTitle(a), due: formatDue(a.dueDate, now, r.tz), minutes: a.estimatedMinutes },
    { userId: a.userId, localDate: localDayString(now, r.tz) }
  );
  if (!copy) return { sent: false, skipped: 'no_real_data' };
  return deliver({
    recipient: r,
    type: NotificationType.ASSIGNMENT,
    reason: NotificationReason.ASSIGNMENT_NEW,
    copy,
    data: { type: 'assignment', assignmentId: a.id },
    idempotencyKey: `assignment_new:${a.id}`,
    entityId: a.id,
    entityType: 'assignment',
    now,
    respectQuietHours: true, // deferred: the tick retries once quiet hours end (08:00 local)
    reengagement: false
  });
}

/** Call right after an Assignment is created. Never throws. */
export async function notifyNewAssignment(assignmentId: string, now: Date = new Date()): Promise<DeliverResult> {
  try {
    const a = (await prisma.assignment.findUnique({ where: { id: assignmentId }, select: ASSIGNMENT_SELECT })) as AssignmentRow | null;
    if (!a) return { sent: false, skipped: 'not_found' };
    return await sendNewAssignment(a, now);
  } catch (err) {
    console.warn('[studyPushes] notifyNewAssignment failed', assignmentId, err);
    return { sent: false, skipped: 'exception' };
  }
}

// ─── 2. due reminders ────────────────────────────────────────────────────────

async function sendDueReminder(a: AssignmentRow, now: Date, cache?: Map<string, Recipient | null>): Promise<DeliverResult> {
  if (DONE_ASSIGNMENT_STATUSES.includes(String(a.status))) return { sent: false, skipped: 'submitted' };
  const r = await loadRecipient(a.userId, cache);
  if (!r) return { sent: false, skipped: 'no_user' };
  const daysLeft = localDayDiff(now, a.dueDate, r.tz);
  if (!(STUDY_PUSH_CONFIG.dueStagesDays as readonly number[]).includes(daysLeft)) return { sent: false, skipped: 'not_a_stage' };
  const hour = localHour(now, r.tz);
  if (hour < STUDY_PUSH_CONFIG.windowStartHour || hour >= STUDY_PUSH_CONFIG.windowEndHour) {
    return { sent: false, skipped: 'outside_window' };
  }
  const submission = await prisma.assignmentSubmission.findUnique({ where: { assignmentId: a.id }, select: { id: true } });
  if (submission) return { sent: false, skipped: 'submitted' };
  const copy = dueReminderCopy(
    { subject: subjectOf(a), short: shortAssignmentTitle(a), daysLeft, minutes: a.estimatedMinutes },
    { userId: a.userId, localDate: localDayString(now, r.tz) }
  );
  if (!copy) return { sent: false, skipped: 'no_real_data' };
  return deliver({
    recipient: r,
    type: NotificationType.ASSIGNMENT,
    reason: NotificationReason.ASSIGNMENT_DUE,
    copy,
    data: { type: 'assignment', assignmentId: a.id },
    idempotencyKey: `assignment_due:${a.id}:${daysLeft}d`,
    entityId: a.id,
    entityType: 'assignment',
    now,
    respectQuietHours: true,
    reengagement: false
  });
}

// ─── 3. graded ───────────────────────────────────────────────────────────────

/**
 * Graded push with the real result. `scoreText` is "8/10" or "82%"; `tips` is
 * the number of concrete feedback items. Never throws.
 */
export async function notifyAssignmentGraded(args: {
  assignmentId: string;
  scoreText: string;
  tips: number;
  perfect: boolean;
  target?: string;
  now?: Date;
}): Promise<DeliverResult> {
  const now = args.now ?? new Date();
  try {
    const a = (await prisma.assignment.findUnique({ where: { id: args.assignmentId }, select: ASSIGNMENT_SELECT })) as AssignmentRow | null;
    if (!a) return { sent: false, skipped: 'not_found' };
    const r = await loadRecipient(a.userId);
    if (!r) return { sent: false, skipped: 'no_user' };
    const copy = gradedCopy(
      { short: shortAssignmentTitle(a), scoreText: args.scoreText, tips: args.tips, perfect: args.perfect, target: args.target },
      { userId: a.userId, localDate: localDayString(now, r.tz) }
    );
    if (!copy) return { sent: false, skipped: 'no_real_data' };
    return await deliver({
      recipient: r,
      type: NotificationType.ASSIGNMENT,
      reason: NotificationReason.ASSIGNMENT_GRADED,
      copy,
      data: { type: 'assignment', assignmentId: a.id, view: 'results' },
      idempotencyKey: `assignment_graded:${a.id}`,
      entityId: a.id,
      entityType: 'assignment',
      now,
      respectQuietHours: false, // the learner just submitted — they are waiting for it
      reengagement: false
    });
  } catch (err) {
    console.warn('[studyPushes] notifyAssignmentGraded failed', args.assignmentId, err);
    return { sent: false, skipped: 'exception' };
  }
}

// ─── 4. spaced review ────────────────────────────────────────────────────────

type QuizRow = {
  id: string;
  userId: string;
  topic: string;
  createdAt: Date;
  failedQuestionIds?: string[] | null;
  questions?: unknown[] | null;
  totalQuestions?: number | bigint | null;
  timeSpent?: number | bigint | null;
  completed?: boolean | null;
};

async function reviewedSince(userId: string, topic: string, since: Date): Promise<boolean> {
  const later = await prisma.quizResult.findFirst({
    where: { userId, topic, createdAt: { gt: since } },
    select: { id: true }
  });
  return Boolean(later);
}

function reviewHour(r: Recipient): number {
  const h = r.prefs?.preferredLocalHour ?? STUDY_PUSH_CONFIG.defaultReviewHour;
  return Math.min(STUDY_PUSH_CONFIG.windowEndHour - 1, Math.max(STUDY_PUSH_CONFIG.windowStartHour, h));
}

async function sendReview(q: QuizRow, now: Date, cache?: Map<string, Recipient | null>): Promise<DeliverResult> {
  const missed = (q.failedQuestionIds ?? []).length;
  if (missed === 0 || !clean(q.topic)) return { sent: false, skipped: 'nothing_missed' };
  const r = await loadRecipient(q.userId, cache);
  if (!r) return { sent: false, skipped: 'no_user' };
  const offset = localDayDiff(q.createdAt, now, r.tz);
  if (!(STUDY_PUSH_CONFIG.reviewOffsetsDays as readonly number[]).includes(offset)) return { sent: false, skipped: 'not_a_stage' };
  const hour = localHour(now, r.tz);
  if (hour < reviewHour(r) || hour >= STUDY_PUSH_CONFIG.windowEndHour) return { sent: false, skipped: 'outside_window' };
  if (await reviewedSince(q.userId, q.topic, q.createdAt)) return { sent: false, skipped: 'reviewed' };
  const topic = clip(q.topic, 40);
  const copy = reviewCopy({ topic, missed, dayOffset: offset }, { userId: q.userId, localDate: localDayString(now, r.tz) });
  if (!copy) return { sent: false, skipped: 'no_real_data' };
  return deliver({
    recipient: r,
    type: NotificationType.QUIZ_REVIEW,
    reason: NotificationReason.QUIZ_REVIEW_DUE,
    copy,
    data: { type: 'review', quizResultId: q.id, topic: q.topic },
    idempotencyKey: `quiz_review:${q.id}:d${offset}`,
    entityId: q.id,
    entityType: 'quiz',
    now,
    respectQuietHours: true,
    reengagement: true,
    quizCategory: true
  });
}

// ─── 5. live quiz results ────────────────────────────────────────────────────

type LiveParticipant = {
  userId?: string;
  email?: string;
  score?: number;
  accuracy?: number;
  completedAt?: string | Date;
  resultId?: string;
};

/** Rank participants (score desc, accuracy desc, earliest finish) — mirrors the leaderboard. */
export function rankParticipants(ps: LiveParticipant[]): Array<LiveParticipant & { rank: number }> {
  return [...ps]
    .sort((a, b) => {
      if ((b.score ?? 0) !== (a.score ?? 0)) return (b.score ?? 0) - (a.score ?? 0);
      if ((b.accuracy ?? 0) !== (a.accuracy ?? 0)) return (b.accuracy ?? 0) - (a.accuracy ?? 0);
      return new Date(a.completedAt ?? 0).getTime() - new Date(b.completedAt ?? 0).getTime();
    })
    .map((p, i) => ({ ...p, rank: i + 1 }));
}

/** Push every participant their rank when the teacher ends a live session. Never throws. */
export async function notifyLiveQuizResults(
  session: { sessionCode: string; title?: string | null; topic?: string | null; numberOfQuestions?: number | bigint | null; participants?: unknown },
  now: Date = new Date()
): Promise<{ sent: number; skipped: number }> {
  const stats = { sent: 0, skipped: 0 };
  try {
    const raw = Array.isArray(session.participants) ? (session.participants as unknown[]) : [];
    const ps = raw
      .map((p) => {
        try {
          return typeof p === 'string' ? JSON.parse(p) : p;
        } catch {
          return null;
        }
      })
      .filter((p): p is LiveParticipant => !!p && typeof p === 'object');
    const ranked = rankParticipants(ps);
    const quizTitle = clean(session.title) || clean(session.topic);
    const questions = Number(session.numberOfQuestions ?? 0);
    for (const p of ranked) {
      if (!p.userId || !p.resultId) {
        stats.skipped++;
        continue;
      }
      const r = await loadRecipient(p.userId);
      const copy = r
        ? liveResultCopy(
            { rank: p.rank, total: ranked.length, quizTitle, score: Number(p.score ?? 0), questions },
            { userId: p.userId, localDate: localDayString(now, r.tz) }
          )
        : null;
      if (!r || !copy) {
        stats.skipped++;
        continue;
      }
      const res = await deliver({
        recipient: r,
        type: NotificationType.QUIZ_RESULT,
        reason: NotificationReason.LIVE_QUIZ_RESULT,
        copy,
        data: { type: 'quiz_result', resultId: p.resultId },
        idempotencyKey: `live_result:${session.sessionCode}:${p.userId}`,
        entityId: p.resultId,
        entityType: 'quiz',
        now,
        respectQuietHours: false, // live class just ended — results are expected now
        reengagement: false
      });
      if (res.sent) stats.sent++;
      else stats.skipped++;
    }
  } catch (err) {
    console.warn('[studyPushes] notifyLiveQuizResults failed', session.sessionCode, err);
  }
  return stats;
}

// ─── 5b. challenge taken ─────────────────────────────────────────────────────

export function challengeTakenCopy(v: {
  nickname: string;
  score: number;
  total: number;
  challengerScore: number;
  topic: string;
}): Copy | null {
  const nickname = clean(v.nickname);
  if (!nickname || v.total <= 0) return null;
  const topic = clean(v.topic) ? `${clip(v.topic, 40)} ` : '';
  return {
    title: `${nickname} took your ${topic}challenge`,
    body: `${nickname} scored ${v.score}/${v.total} on your ${topic}challenge — you got ${v.challengerScore}/${v.total}`
  };
}

/**
 * Tell the challenger that someone took their challenge link. One push per
 * attempt; opens the challenger's own result. Never throws.
 */
export async function notifyChallengeTaken(
  i: {
    challengerId: string;
    attemptId: string;
    resultId: string;
    nickname: string;
    score: number;
    total: number;
    challengerScore: number;
    topic: string;
  },
  now: Date = new Date()
): Promise<DeliverResult> {
  try {
    const copy = challengeTakenCopy(i);
    const r = copy ? await loadRecipient(i.challengerId) : null;
    if (!r || !copy) return { sent: false, skipped: 'no_real_data' };
    return await deliver({
      recipient: r,
      type: NotificationType.QUIZ_RESULT,
      reason: NotificationReason.CHALLENGE_TAKEN,
      copy,
      data: { type: 'quiz_result', resultId: i.resultId },
      idempotencyKey: `challenge_attempt:${i.attemptId}`,
      entityId: i.resultId,
      entityType: 'quiz',
      now,
      respectQuietHours: true,
      reengagement: false
    });
  } catch (err) {
    console.warn('[studyPushes] notifyChallengeTaken failed', i.attemptId, err);
    return { sent: false, skipped: 'error' };
  }
}

// ─── 6. unfinished quiz ──────────────────────────────────────────────────────

/** Progress of an incomplete QuizResult: question they stopped at, total, minutes left. */
export function quizProgress(q: QuizRow): { at: number; of: number; remainingMin: number } | null {
  const answered = Array.isArray(q.questions) ? q.questions.length : 0;
  const of = Number(q.totalQuestions ?? 0);
  if (answered <= 0 || of <= 0 || answered >= of) return null;
  const spent = Number(q.timeSpent ?? 0); // seconds
  const perQ = spent > 0 ? spent / answered : 60;
  const remainingMin = Math.max(1, Math.ceil(((of - answered) * perQ) / 60));
  return { at: answered + 1, of, remainingMin };
}

async function sendUnfinished(q: QuizRow, now: Date, cache?: Map<string, Recipient | null>): Promise<DeliverResult> {
  const age = now.getTime() - q.createdAt.getTime();
  if (age < STUDY_PUSH_CONFIG.unfinishedMinHours * MS_PER_HOUR || age > STUDY_PUSH_CONFIG.unfinishedMaxHours * MS_PER_HOUR) {
    return { sent: false, skipped: 'not_in_window' };
  }
  const progress = quizProgress(q);
  if (!progress || !clean(q.topic)) return { sent: false, skipped: 'no_progress' };
  const r = await loadRecipient(q.userId, cache);
  if (!r) return { sent: false, skipped: 'no_user' };
  const hour = localHour(now, r.tz);
  if (hour < STUDY_PUSH_CONFIG.windowStartHour || hour >= STUDY_PUSH_CONFIG.windowEndHour) {
    return { sent: false, skipped: 'outside_window' };
  }
  if (await reviewedSince(q.userId, q.topic, q.createdAt)) return { sent: false, skipped: 'finished' };
  const copy = unfinishedCopy(
    { topic: clip(q.topic, 40), ...progress },
    { userId: q.userId, localDate: localDayString(now, r.tz) }
  );
  if (!copy) return { sent: false, skipped: 'no_real_data' };
  return deliver({
    recipient: r,
    type: NotificationType.QUIZ_UNFINISHED,
    reason: NotificationReason.QUIZ_UNFINISHED,
    copy,
    data: { type: 'quiz', quizId: q.id },
    idempotencyKey: `quiz_unfinished:${q.id}`,
    entityId: q.id,
    entityType: 'quiz',
    now,
    respectQuietHours: true,
    reengagement: true,
    quizCategory: true
  });
}

// ─── 7. question of the day ──────────────────────────────────────────────────

export const QOTD_CATEGORY = 'qotd';
const QOTD_ACTIVE_WITHIN_DAYS = 30;

/**
 * Title "{topic}: question of the day"; body = the question followed by the
 * lettered options (iOS action buttons are fixed per category — "A".."D" —
 * so the options themselves have to be readable in the body).
 */
export function qotdCopy(v: { topic: string; question: string; options: string[] }): Copy | null {
  const question = clip(v.question, 220);
  const options = (v.options ?? []).map((o) => clip(o, 70));
  if (!question || options.length !== 4 || options.some((o) => !o)) return null;
  const topic = clip(v.topic, 40);
  return {
    title: topic ? `${topic}: question of the day` : 'Question of the day',
    body: [question, ...options.map((o, i) => `${'ABCD'[i]}. ${o}`)].join('\n')
  };
}

async function sendQuestionOfTheDay(userId: string, now: Date, cache?: Map<string, Recipient | null>): Promise<DeliverResult> {
  const r = await loadRecipient(userId, cache);
  if (!r) return { sent: false, skipped: 'no_user' };
  if (!r.notificationsEnabled || r.prefs?.enabled === false) return { sent: false, skipped: 'disabled' };
  if (r.prefs?.quizReminders === false) return { sent: false, skipped: 'category_disabled' };
  const hour = localHour(now, r.tz);
  if (hour < reviewHour(r) || hour >= STUDY_PUSH_CONFIG.windowEndHour) return { sent: false, skipped: 'outside_window' };
  const localDate = localDayString(now, r.tz);
  const idempotencyKey = `qotd:${userId}:${localDate}`;
  // Cheap gates before touching the question store / generator.
  const dup = await prisma.notificationLog.findFirst({
    where: { idempotencyKey, status: { in: SENT_STATUSES } },
    select: { id: true }
  });
  if (dup) return { sent: false, skipped: 'duplicate' };
  const last = await lastLearningAt(userId);
  if (!last || now.getTime() - last.getTime() > QOTD_ACTIVE_WITHIN_DAYS * MS_PER_DAY) return { sent: false, skipped: 'dormant' };
  if (last.getTime() >= localDayStartUtc(now, r.tz).getTime()) return { sent: false, skipped: 'active_today' };

  const q = await getQuestionOfTheDay(userId, { now });
  if (!q) return { sent: false, skipped: 'no_real_data' };
  if (q.answeredAtMs != null) return { sent: false, skipped: 'answered' };
  const copy = qotdCopy(q);
  if (!copy) return { sent: false, skipped: 'no_real_data' };
  return deliver({
    recipient: r,
    type: NotificationType.QUESTION_OF_THE_DAY,
    reason: NotificationReason.QUESTION_OF_THE_DAY,
    copy,
    data: { type: 'qotd', id: q.date, options: q.options, categoryIdentifier: QOTD_CATEGORY },
    idempotencyKey,
    entityId: q._id,
    entityType: 'qotd',
    now,
    respectQuietHours: true,
    reengagement: true,
    quizCategory: true
  });
}

// ─── 8. exam countdown ───────────────────────────────────────────────────────

/** Daily in the last two weeks; every third day before that. */
export function isExamNudgeDay(daysLeft: number): boolean {
  if (!Number.isInteger(daysLeft) || daysLeft < 0) return false;
  return daysLeft <= 14 || daysLeft % 3 === 0;
}

/** "Chemistry exam in 12 days" · "Today's 25-min session covers Electrolysis." */
export function examCountdownCopy(v: { subject: string; daysLeft: number; minutes: number; topic: string }): Copy | null {
  const subject = clip(v.subject, 40);
  const topic = clip(v.topic, 60);
  if (!subject || !topic || !(v.minutes > 0) || !Number.isInteger(v.daysLeft) || v.daysLeft < 0) return null;
  const when = v.daysLeft === 0 ? 'is today' : v.daysLeft === 1 ? 'is tomorrow' : `in ${v.daysLeft} days`;
  const covers = topic.toLowerCase() === subject.toLowerCase() ? 'is ready' : `covers ${topic}`;
  return { title: `${subject} exam ${when}`, body: `Today's ${v.minutes}-min session ${covers}.` };
}

async function sendExamCountdown(userId: string, now: Date, cache?: Map<string, Recipient | null>): Promise<DeliverResult> {
  const r = await loadRecipient(userId, cache);
  if (!r) return { sent: false, skipped: 'no_user' };
  if (!r.notificationsEnabled || r.prefs?.enabled === false) return { sent: false, skipped: 'disabled' };
  const hour = localHour(now, r.tz);
  if (hour < reviewHour(r) || hour >= STUDY_PUSH_CONFIG.windowEndHour) return { sent: false, skipped: 'outside_window' };
  const today = await getStudyToday(userId, now);
  if (!today.exam || !today.session) return { sent: false, skipped: 'no_exam' };
  if (today.session.done) return { sent: false, skipped: 'session_done' };
  if (!isExamNudgeDay(today.exam.daysLeft)) return { sent: false, skipped: 'not_a_stage' };
  const copy = examCountdownCopy({
    subject: today.exam.subject,
    daysLeft: today.exam.daysLeft,
    minutes: today.session.minutes,
    topic: today.session.topic
  });
  if (!copy) return { sent: false, skipped: 'no_real_data' };
  return deliver({
    recipient: r,
    type: NotificationType.STUDY_SESSION,
    reason: NotificationReason.EXAM_COUNTDOWN,
    copy,
    data: { type: 'study_session', goalType: 'exam', examId: today.exam.id, minutes: today.session.minutes },
    idempotencyKey: `exam_countdown:${today.exam.id}:${localDayString(now, r.tz)}`,
    entityId: today.exam.id,
    entityType: 'exam',
    now,
    respectQuietHours: true,
    reengagement: true
  });
}

// ─── tick ────────────────────────────────────────────────────────────────────

export interface StudyTickStats {
  newAssignment: number;
  due: number;
  review: number;
  unfinished: number;
  qotd: number;
  exam: number;
  errors: number;
  /** Pushes sent by tick extensions (e.g. the XP economy), by extension name. */
  extensions?: Record<string, number>;
}

/**
 * Other modules join this 15-minute tick instead of running their own cron.
 * An extension gets the tick's recipient cache and the users with an active
 * device, and returns how many pushes it sent.
 */
export type TickExtension = (now: Date, ctx: { cache: Map<string, Recipient | null>; userIds: string[] }) => Promise<number>;
const tickExtensions = new Map<string, TickExtension>();
export function registerTickExtension(name: string, fn: TickExtension): void {
  tickExtensions.set(name, fn);
}

export async function runStudyPushTick(now: Date = new Date()): Promise<StudyTickStats> {
  const stats: StudyTickStats = { newAssignment: 0, due: 0, review: 0, unfinished: 0, qotd: 0, exam: 0, errors: 0 };
  const cache = new Map<string, Recipient | null>();
  let deviceUserIds: string[] = [];
  const run = async <T>(rows: T[], fn: (row: T) => Promise<DeliverResult>, key: keyof StudyTickStats) => {
    for (const row of rows) {
      try {
        if ((await fn(row)).sent) stats[key]++;
      } catch (err) {
        stats.errors++;
        console.warn('[studyPushes] tick item failed', key, err);
      }
    }
  };

  // 1. New assignments not yet announced (e.g. created during quiet hours).
  const fresh = (await prisma.assignment.findMany({
    where: {
      createdAt: { gte: new Date(now.getTime() - STUDY_PUSH_CONFIG.newAssignmentLookbackHours * MS_PER_HOUR) },
      status: { notIn: DONE_ASSIGNMENT_STATUSES }
    },
    select: ASSIGNMENT_SELECT,
    take: 1000
  })) as AssignmentRow[];
  await run(fresh, (a) => sendNewAssignment(a, now, cache), 'newAssignment');

  // 2. Due reminders (3d / 1d / due day).
  const due = (await prisma.assignment.findMany({
    where: {
      dueDate: { gte: new Date(now.getTime() - MS_PER_DAY), lte: new Date(now.getTime() + 4 * MS_PER_DAY) },
      status: { notIn: DONE_ASSIGNMENT_STATUSES }
    },
    select: ASSIGNMENT_SELECT,
    take: 2000
  })) as AssignmentRow[];
  await run(due, (a) => sendDueReminder(a, now, cache), 'due');

  // 4. Spaced review (+1/+3/+7 days) — newest result per user+topic only.
  const recent = (await prisma.quizResult.findMany({
    where: { createdAt: { gte: new Date(now.getTime() - 8 * MS_PER_DAY) }, completed: true },
    select: { id: true, userId: true, topic: true, createdAt: true, failedQuestionIds: true },
    orderBy: { createdAt: 'desc' },
    take: 5000
  })) as QuizRow[];
  const seen = new Set<string>();
  const reviewRows = recent.filter((q) => {
    const k = `${q.userId}|${q.topic}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return (q.failedQuestionIds ?? []).length > 0;
  });
  await run(reviewRows, (q) => sendReview(q, now, cache), 'review');

  // 6. Unfinished quizzes (2–24h old, progress known).
  const open = (await prisma.quizResult.findMany({
    where: {
      completed: false,
      createdAt: {
        gte: new Date(now.getTime() - STUDY_PUSH_CONFIG.unfinishedMaxHours * MS_PER_HOUR),
        lte: new Date(now.getTime() - STUDY_PUSH_CONFIG.unfinishedMinHours * MS_PER_HOUR)
      }
    },
    select: { id: true, userId: true, topic: true, createdAt: true, questions: true, totalQuestions: true, timeSpent: true },
    take: 2000
  })) as unknown as QuizRow[];
  await run(open, (q) => sendUnfinished(q, now, cache), 'unfinished');

  // 8. Exam countdown — before question of the day: with an exam coming, today's
  //    planned session is the more useful thing to put in the day's one slot.
  try {
    // UTC yesterday: no local "today" anywhere is earlier than that.
    const from = new Date(now.getTime() - MS_PER_DAY).toISOString().slice(0, 10);
    const examUsers = [...new Set((await findUpcomingExams(from)).map((e) => e.userId).filter(Boolean))];
    await run(examUsers, (userId) => sendExamCountdown(userId, now, cache), 'exam');
  } catch (err) {
    stats.errors++;
    console.warn('[studyPushes] exam countdown step failed', err);
  }

  // 7. Question of the day — after the rules above, so a specific review /
  //    unfinished-quiz push wins the day's single re-engagement slot.
  try {
    const deviceRows = (await prisma.device.findMany({
      where: { isActive: true },
      distinct: ['userId'],
      select: { userId: true }
    })) as Array<{ userId: string }>;
    const qotdUsers = (deviceRows ?? []).map((d) => d.userId).filter(Boolean);
    deviceUserIds = qotdUsers;
    await run(qotdUsers, (userId) => sendQuestionOfTheDay(userId, now, cache), 'qotd');
  } catch (err) {
    stats.errors++;
    console.warn('[studyPushes] question-of-the-day step failed', err);
  }

  // Extensions (XP economy: league rollover + pushes, Pro pass expiry, nudges).
  for (const [name, fn] of tickExtensions) {
    try {
      (stats.extensions ??= {})[name] = await fn(now, { cache, userIds: deviceUserIds });
    } catch (err) {
      stats.errors++;
      console.warn('[studyPushes] tick extension failed', name, err);
    }
  }

  return stats;
}

let registered = false;
export function initStudyPushScheduler(): void {
  if (registered) return;
  registered = true;
  // Every 15 minutes, off the hour.
  cron.schedule('7,22,37,52 * * * *', async () => {
    try {
      const stats = await withHeartbeat('study-pushes', () => runStudyPushTick());
      console.log('[studyPushes] tick', JSON.stringify(stats));
    } catch (err) {
      console.error('[studyPushes] tick failed', err);
    }
  });
}

export const __test = { sendNewAssignment, sendDueReminder, sendReview, sendUnfinished, sendQuestionOfTheDay, sendExamCountdown, loadRecipient };
