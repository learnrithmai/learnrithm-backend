/**
 * Streaks, assignments and notifications for a partner's students.
 *
 *  - Streak: days in a row a student did some learning (asked the tutor,
 *    answered a question, finished a lesson). Counted in the student's own
 *    time zone when the partner gives one, otherwise UTC.
 *  - Assignment: a set of questions (from notes the partner uploaded) given to
 *    a list of students with an optional due date; each student submits once
 *    and the answers feed their mastery.
 *  - Notifications: what is worth telling a student right now (a review is
 *    due, a streak is about to end, an assignment is due), worked out from
 *    their data. We do not send anything to students: the partner reads the
 *    list and sends it through its own push, SMS or email.
 *
 * None of this calls the model, so none of it costs credits.
 */
import { DevApiError } from './guard';
import { studentMastery } from './learning';
import { gradeAttempt, questionView } from './questions';
import { devStore, newId, type Assignment, type AssignmentSubmission, type Course, type LearnDocument, type LearnQuestion, type Streak } from './store';
import { emitWebhook } from './webhooks';

const DAY_MS = 86_400_000;
const MILESTONES = new Set([3, 7, 14, 30, 60, 100, 200, 365]);
export const ASSIGNMENT_LIMITS = { maxStudents: 500, maxQuestions: 30 };

// ── Streaks ─────────────────────────────────────────────────────────────────
export function validTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}
/** The calendar date (YYYY-MM-DD) at a moment, in a time zone. */
export function localDay(at: number, zone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(at));
}
const dayBefore = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) - DAY_MS).toISOString().slice(0, 10);

const streakId = (partnerId: string, endUserId: string) => `${partnerId}:${endUserId}`;

/**
 * Counts today as an active day for the student. Safe to call on every piece
 * of activity: only the first call of a day changes anything. Never throws.
 */
export async function touchStreak(partnerId: string, endUserId: string, opts: { timezone?: string | null; now?: number } = {}): Promise<Streak | null> {
  try {
    const { streaks } = devStore().colls;
    const now = opts.now ?? Date.now();
    const id = streakId(partnerId, endUserId);
    const existing = (await streaks.findOne({ _id: id })) as Streak | null;
    const zone = opts.timezone && validTimeZone(opts.timezone) ? opts.timezone : (existing?.timezone ?? 'UTC');
    const today = localDay(now, zone);
    // The time zone became known (or changed) since the last counted day: read that day again in the new zone,
    // or the same evening counts twice (UTC says the 25th, Lagos already says the 26th).
    const lastDay = existing ? (existing.timezone === zone ? existing.lastDay : localDay(existing.updatedAt, zone)) : null;
    if (existing && lastDay === today && existing.timezone === zone) return existing;
    // Activity dated before the last counted day (results being imported) never moves a streak backwards.
    if (existing && lastDay && today < lastDay) return existing;
    const continued = existing && lastDay === dayBefore(today);
    const current = existing && lastDay === today ? existing.current : continued ? existing.current + 1 : 1;
    const next: Streak = {
      _id: id,
      partnerId,
      endUserId,
      timezone: zone,
      current,
      longest: Math.max(existing?.longest ?? 0, current),
      lastDay: today,
      activeDays: (existing?.activeDays ?? 0) + (lastDay === today ? 0 : 1),
      updatedAt: now,
    };
    const { _id, ...fields } = next;
    await streaks.findAndModify({ _id }, { $set: fields }, true);
    if (lastDay !== today && MILESTONES.has(current)) emitWebhook(partnerId, 'streak.milestone', { user_id: endUserId, days: current });
    return next;
  } catch {
    return null;
  }
}

function streakView(endUserId: string, streak: Streak | null, now = Date.now()) {
  const zone = streak?.timezone ?? 'UTC';
  const today = localDay(now, zone);
  const activeToday = streak?.lastDay === today;
  const alive = !!streak && (activeToday || streak.lastDay === dayBefore(today));
  return {
    user_id: endUserId,
    current: alive ? streak.current : 0,
    longest: streak?.longest ?? 0,
    active_today: activeToday,
    // Active yesterday but not yet today: the streak ends at midnight unless they study.
    at_risk: alive && !activeToday,
    last_active_day: streak?.lastDay ?? null,
    active_days: streak?.activeDays ?? 0,
    timezone: zone,
  };
}
export async function getStreak(partnerId: string, endUserId: string) {
  return streakView(endUserId, (await devStore().colls.streaks.findOne({ _id: streakId(partnerId, endUserId) })) as Streak | null);
}
export async function checkInStreak(partnerId: string, endUserId: string, timezone?: string) {
  if (timezone && !validTimeZone(timezone)) throw new DevApiError(400, 'invalid_request', 'timezone must be an IANA name such as "Africa/Lagos".');
  return streakView(endUserId, await touchStreak(partnerId, endUserId, { timezone }));
}

// ── Assignments ─────────────────────────────────────────────────────────────
export interface AssignmentInput {
  title: string;
  instructions?: string | null;
  documentId: string;
  userIds: string[];
  dueAt?: number | null;
  numQuestions?: number;
}

export async function createAssignment(partnerId: string, doc: LearnDocument, input: AssignmentInput): Promise<Assignment> {
  const store = devStore();
  const questions = (await store.colls.questions.find({ documentId: doc._id }, { sort: { order: 1 }, limit: ASSIGNMENT_LIMITS.maxQuestions })) as LearnQuestion[];
  const chosen = questions.slice(0, input.numQuestions ?? questions.length);
  if (!chosen.length) throw new DevApiError(400, 'invalid_request', 'This document has no questions to assign.');
  const now = Date.now();
  const assignment: Assignment = {
    _id: newId('asg'),
    partnerId,
    title: input.title,
    instructions: input.instructions ?? null,
    documentId: doc._id,
    topic: doc.topic,
    questionIds: chosen.map((q) => q._id),
    userIds: [...new Set(input.userIds)],
    dueAt: input.dueAt ?? null,
    createdAt: now,
  };
  await store.colls.assignments.insert(assignment);
  return assignment;
}

export async function assignmentFor(partnerId: string, id: string): Promise<Assignment> {
  const row = (await devStore().colls.assignments.findOne({ _id: id })) as Assignment | null;
  if (!row || row.partnerId !== partnerId) throw new DevApiError(404, 'assignment_not_found', 'No such assignment.');
  return row;
}
const submissionsOf = (assignmentId: string) => devStore().colls.assignmentSubmissions.find({ assignmentId }, { limit: ASSIGNMENT_LIMITS.maxStudents }) as Promise<AssignmentSubmission[]>;
const iso = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString() : null);

type StudentStatus = 'assigned' | 'overdue' | 'submitted' | 'submitted_late';
function statusOf(a: Assignment, s: AssignmentSubmission | undefined, now: number): StudentStatus {
  if (s) return s.late ? 'submitted_late' : 'submitted';
  return a.dueAt && a.dueAt < now ? 'overdue' : 'assigned';
}

export function assignmentSummary(a: Assignment, submissions: AssignmentSubmission[], now = Date.now()) {
  const done = submissions.filter((s) => a.userIds.includes(s.endUserId));
  return {
    assignment_id: a._id,
    title: a.title,
    instructions: a.instructions,
    document_id: a.documentId,
    topic: a.topic,
    due_at: iso(a.dueAt),
    past_due: !!a.dueAt && a.dueAt < now,
    questions_total: a.questionIds.length,
    students_total: a.userIds.length,
    submitted: done.length,
    average_percent: done.length ? Math.round(done.reduce((n, s) => n + s.percent, 0) / done.length) : null,
    created_at: iso(a.createdAt),
  };
}

export async function assignmentDetail(a: Assignment) {
  const now = Date.now();
  const [submissions, questions] = await Promise.all([submissionsOf(a._id), devStore().colls.questions.find({ documentId: a.documentId }, { sort: { order: 1 }, limit: 100 }) as Promise<LearnQuestion[]>]);
  const byUser = new Map(submissions.map((s) => [s.endUserId, s]));
  const wanted = new Set(a.questionIds);
  return {
    ...assignmentSummary(a, submissions, now),
    questions: questions.filter((q) => wanted.has(q._id)).map(questionView),
    students: a.userIds.map((userId) => {
      const s = byUser.get(userId);
      return { user_id: userId, status: statusOf(a, s, now), score: s?.score ?? null, total: s?.total ?? null, percent: s?.percent ?? null, submitted_at: iso(s?.submittedAt) };
    }),
  };
}

/** A partner's assignments, newest first; with `endUserId`, only that student's, each with the student's own status. */
export async function listAssignments(partnerId: string, endUserId: string | null, limit: number) {
  const now = Date.now();
  const rows = (await devStore().colls.assignments.find({ partnerId }, { sort: { createdAt: -1 }, limit: 200 })) as Assignment[];
  const mine = (endUserId ? rows.filter((a) => a.userIds.includes(endUserId)) : rows).slice(0, limit);
  return Promise.all(
    mine.map(async (a) => {
      const submissions = await submissionsOf(a._id);
      const summary = assignmentSummary(a, submissions, now);
      if (!endUserId) return summary;
      const s = submissions.find((row) => row.endUserId === endUserId);
      return { ...summary, student: { user_id: endUserId, status: statusOf(a, s, now), score: s?.score ?? null, percent: s?.percent ?? null, submitted_at: iso(s?.submittedAt) } };
    }),
  );
}

export async function submitAssignment(a: Assignment, endUserId: string, answers: Array<{ question_id: string; answer: unknown }>) {
  if (!a.userIds.includes(endUserId)) throw new DevApiError(403, 'not_assigned', 'This assignment was not given to this user.');
  const { assignmentSubmissions } = devStore().colls;
  const id = `${a._id}:${endUserId}`;
  const now = Date.now();
  // Reserved before grading, so two submissions at once cannot both count toward mastery.
  const reserved = await assignmentSubmissions.insert({ _id: id, assignmentId: a._id, partnerId: a.partnerId, endUserId, score: 0, total: 0, percent: 0, late: false, submittedAt: now, attemptId: null } satisfies AssignmentSubmission);
  if (!reserved) throw new DevApiError(409, 'already_submitted', 'This user has already submitted this assignment.');
  try {
    const graded = await gradeAttempt(a.partnerId, endUserId, answers, new Set(a.questionIds));
    // Questions left unanswered count as wrong: the score is out of the whole assignment.
    const total = a.questionIds.length;
    const percent = Math.round((graded.score / total) * 100);
    const late = !!a.dueAt && now > a.dueAt;
    await assignmentSubmissions.findAndModify({ _id: id }, { $set: { score: graded.score, total, percent, late, attemptId: graded.attempt_id } });
    emitWebhook(a.partnerId, 'assignment.submitted', { assignment_id: a._id, user_id: endUserId, score: graded.score, total, percent, late });
    return { ...graded, assignment_id: a._id, total, percent, unanswered: total - graded.results.length, late };
  } catch (error) {
    await assignmentSubmissions.deleteMany({ _id: id });
    throw error;
  }
}

export async function deleteAssignment(a: Assignment): Promise<void> {
  const { assignments, assignmentSubmissions } = devStore().colls;
  await assignmentSubmissions.deleteMany({ assignmentId: a._id });
  await assignments.deleteMany({ _id: a._id });
}

// ── Notifications ───────────────────────────────────────────────────────────
export interface StudentNotification {
  id: string;
  type: 'assignment_overdue' | 'assignment_due' | 'streak_at_risk' | 'review_due' | 'struggling' | 'course_ready' | 'course_continue';
  priority: 'high' | 'normal' | 'low';
  title: string;
  body: string;
  data: Record<string, unknown>;
}
const ORDER = { high: 0, normal: 1, low: 2 };
const list = (items: string[]) => (items.length <= 2 ? items.join(' and ') : `${items.slice(0, 2).join(', ')} and ${items.length - 2} more`);
const hoursLeft = (ms: number) => Math.max(1, Math.round(ms / 3_600_000));

/** What is worth telling this student now, most important first. Stable ids let the partner avoid sending one twice. */
export async function notificationsFor(partnerId: string, endUserId: string, now = Date.now()): Promise<StudentNotification[]> {
  const store = devStore();
  const [mastery, streak, assignments, courses] = await Promise.all([
    studentMastery(partnerId, endUserId),
    getStreak(partnerId, endUserId),
    listAssignments(partnerId, endUserId, 50),
    store.colls.courses.find({ partnerId, endUserId }, { sort: { createdAt: -1 }, limit: 10 }) as Promise<Course[]>,
  ]);
  const out: StudentNotification[] = [];

  for (const a of assignments) {
    const student = (a as { student?: { status: StudentStatus } }).student;
    if (!student || !a.due_at) continue;
    const due = Date.parse(a.due_at);
    if (student.status === 'overdue' && now - due < 14 * DAY_MS) {
      out.push({ id: `assignment_overdue:${a.assignment_id}`, type: 'assignment_overdue', priority: 'high', title: 'Assignment overdue', body: `"${a.title}" was due and is not submitted yet. You can still hand it in.`, data: { assignment_id: a.assignment_id, due_at: a.due_at } });
    } else if (student.status === 'assigned' && due - now < 2 * DAY_MS) {
      out.push({ id: `assignment_due:${a.assignment_id}`, type: 'assignment_due', priority: 'high', title: 'Assignment due soon', body: `"${a.title}" is due in ${hoursLeft(due - now)} hours. It has ${a.questions_total} questions.`, data: { assignment_id: a.assignment_id, due_at: a.due_at } });
    }
  }
  if (streak.at_risk && streak.current >= 2) {
    out.push({ id: `streak_at_risk:${streak.last_active_day}`, type: 'streak_at_risk', priority: 'high', title: `Keep your ${streak.current}-day streak`, body: `You have studied ${streak.current} days in a row. Answer one question today to keep it going.`, data: { current: streak.current } });
  }
  if (mastery.review_due.length) {
    out.push({ id: `review_due:${localDay(now, streak.timezone)}`, type: 'review_due', priority: 'normal', title: 'Time to review', body: `${list(mastery.review_due)} ${mastery.review_due.length === 1 ? 'is' : 'are'} starting to fade. A few questions now will make ${mastery.review_due.length === 1 ? 'it' : 'them'} stick.`, data: { concepts: mastery.review_due.slice(0, 10) } });
  }
  if (mastery.weak_concepts.length) {
    out.push({ id: `struggling:${mastery.weak_concepts[0]}`, type: 'struggling', priority: 'normal', title: 'Let us go over this again', body: `${mastery.weak_concepts[0]} is not clicking yet. Ask Kito to explain it a different way.`, data: { concepts: mastery.weak_concepts.slice(0, 10) } });
  }
  for (const course of courses) {
    if (course.status !== 'ready') continue;
    const done = course.completed.length;
    if (done === 0 && now - course.updatedAt < 7 * DAY_MS) {
      out.push({ id: `course_ready:${course._id}`, type: 'course_ready', priority: 'normal', title: 'Your course is ready', body: `"${course.title}" has ${course.lessonsTotal} lessons waiting. Start with the first one.`, data: { course_id: course._id } });
    } else if (done > 0 && done < course.lessonsTotal && now - course.updatedAt > 3 * DAY_MS && now - course.updatedAt < 30 * DAY_MS) {
      out.push({ id: `course_continue:${course._id}`, type: 'course_continue', priority: 'low', title: 'Pick up where you left off', body: `You are ${done} of ${course.lessonsTotal} lessons into "${course.title}".`, data: { course_id: course._id, completed_lessons: done, total_lessons: course.lessonsTotal } });
    }
  }
  return out.sort((a, b) => ORDER[a.priority] - ORDER[b.priority]);
}

/** The same, for the partner's most recently active students: one call for a daily job. */
export async function notificationsForAll(partnerId: string, limit: number) {
  const users = await devStore().listEndUsers(partnerId, { limit, sort: 'recent' });
  const rows = [];
  for (const user of users) {
    const notifications = await notificationsFor(partnerId, user.endUserId);
    if (notifications.length) rows.push({ user_id: user.endUserId, name: user.name ?? null, email: user.email ?? null, notifications });
  }
  return { students_checked: users.length, students: rows };
}
