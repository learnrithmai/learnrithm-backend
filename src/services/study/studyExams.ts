/**
 * Exam mode.
 *
 * An exam is { subject, examDate, courseId? }. Everything else is computed on
 * read from the student's real data:
 *
 *  - Daily plan: one session per local day from today to the day before the
 *    exam. With a linked course the sessions walk its unfinished lessons in
 *    order (several per day, 45 min, when there are more lessons than days);
 *    without one they rotate through the student's weak topics in the
 *    subject (from missed quiz questions), or the subject itself. The last
 *    days (2 when ≥ 7 days are left, 1 when ≥ 3) are revision of weak topics,
 *    and exam day is a 10-minute warm-up.
 *
 *  - Readiness (0–100):
 *        readiness = round(100 × (0.5 × coverage + 0.5 × accuracy))
 *      coverage  with a course: lessons done ÷ lessons in the course
 *                without:       finished exam sessions ÷ target, where
 *                               target = clamp(days from adding the exam to
 *                               the exam date, 3, 14)
 *      accuracy  recency-weighted mean score (0–1) of the 10 newest quiz
 *                results from the last 30 days that belong to the exam (same
 *                course, a topic naming the subject, or the exit quiz of one
 *                of the exam's sessions); weights 1.0, 0.9, … floor 0.1;
 *                0 when there are none.
 */
import prisma from "@/config/db/prisma";
import { localDayString } from "@/utils/streakEngine";
import { parseContentSections } from "@/services/course/progressSync";
import {
  StudyExamDoc,
  StudyGoal,
  StudySessionDoc,
  deleteExam,
  findCompletedSessions,
  findExam,
  findExams,
  insertExam,
  newId,
  updateExam,
} from "./studyStore";

const MS_PER_DAY = 86_400_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const MAX_EXAMS = 10;
export const MAX_PLAN_DAYS = 60;

export class StudyError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

function clean(s: unknown): string {
  return String(s ?? "").replace(/\s+/g, " ").trim();
}

const dayNum = (date: string) => Math.round(Date.parse(`${date}T00:00:00Z`) / MS_PER_DAY);

/** Whole days from one yyyy-MM-dd to another (negative when `to` is earlier). */
export function daysBetween(from: string, to: string): number {
  return dayNum(to) - dayNum(from);
}

export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * MS_PER_DAY).toISOString().slice(0, 10);
}

export function isValidDate(date: unknown): date is string {
  return typeof date === "string" && DATE_RE.test(date) && !Number.isNaN(Date.parse(`${date}T00:00:00Z`));
}

// ─── plan (pure) ─────────────────────────────────────────────────────────────

export interface PlannedDay {
  date: string;
  minutes: 10 | 25 | 45;
  title: string;
  topic: string;
  kind: "learn" | "revision" | "warmup";
}

export function revisionDays(daysLeft: number): number {
  return daysLeft >= 7 ? 2 : daysLeft >= 3 ? 1 : 0;
}

/**
 * One session per day from `today` to the exam. `topics` are what is still to
 * be covered (unfinished lessons, or weak topics); `weakTopics` drive the
 * revision days.
 */
export function buildExamPlan(input: {
  today: string;
  examDate: string;
  subject: string;
  topics: string[];
  weakTopics: string[];
}): PlannedDay[] {
  const daysLeft = daysBetween(input.today, input.examDate);
  if (daysLeft < 0) return [];
  const subject = clean(input.subject) || "your exam";
  const topics = input.topics.map(clean).filter(Boolean);
  const weak = input.weakTopics.map(clean).filter(Boolean);
  const plan: PlannedDay[] = [];
  if (daysLeft === 0) {
    const topic = weak[0] || topics[0] || subject;
    return [{ date: input.today, minutes: 10, title: `Exam-day warm-up: ${topic}`, topic, kind: "warmup" }];
  }
  const rev = revisionDays(daysLeft);
  const learnDays = Math.max(1, daysLeft - rev);
  const perDay = topics.length > learnDays ? Math.ceil(topics.length / learnDays) : 1;
  const revisionPool = weak.length ? weak : topics.length ? topics : [subject];
  for (let i = 0; i < Math.min(daysLeft, MAX_PLAN_DAYS); i++) {
    const date = addDays(input.today, i);
    if (i >= learnDays) {
      const topic = revisionPool[(i - learnDays) % revisionPool.length];
      plan.push({ date, minutes: 25, title: `Revision: ${topic}`, topic, kind: "revision" });
      continue;
    }
    const chunk = topics.slice(i * perDay, i * perDay + perDay);
    if (chunk.length === 0) {
      // Everything is covered: keep it warm with the weakest areas.
      const topic = revisionPool[i % revisionPool.length];
      plan.push({ date, minutes: 25, title: topics.length ? `Revision: ${topic}` : topic, topic, kind: topics.length ? "revision" : "learn" });
      continue;
    }
    const more = chunk.length - 1;
    plan.push({
      date,
      minutes: perDay > 1 ? 45 : 25,
      title: more > 0 ? `${chunk[0]} + ${more} more` : chunk[0],
      topic: chunk[0],
      kind: "learn",
    });
  }
  return plan;
}

// ─── readiness (pure) ────────────────────────────────────────────────────────

/** Recency-weighted mean of 0–100 scores (newest first) as 0–1. */
export function weightedAccuracy(scoresNewestFirst: number[]): number {
  const scores = scoresNewestFirst.slice(0, 10).filter((s) => Number.isFinite(s));
  if (scores.length === 0) return 0;
  let sum = 0;
  let weights = 0;
  scores.forEach((s, i) => {
    const w = Math.max(0.1, 1 - i * 0.1);
    sum += w * Math.min(100, Math.max(0, s));
    weights += w;
  });
  return sum / weights / 100;
}

export function computeReadiness(coverage: number, accuracy: number): number {
  const c = Math.min(1, Math.max(0, Number.isFinite(coverage) ? coverage : 0));
  const a = Math.min(1, Math.max(0, Number.isFinite(accuracy) ? accuracy : 0));
  return Math.round(100 * (0.5 * c + 0.5 * a));
}

export function coverageTarget(createdDate: string, examDate: string): number {
  return Math.min(14, Math.max(3, daysBetween(createdDate, examDate)));
}

// ─── weak topics (pure) ──────────────────────────────────────────────────────

export interface ResultRow {
  id: string;
  topic: string;
  courseId?: string | null;
  score?: number | bigint | null;
  totalQuestions?: number | bigint | null;
  accuracy?: number | null;
  createdAt?: Date;
  questions?: unknown[] | null;
}

export interface WeakTopic {
  topic: string;
  missed: number;
  total: number;
}

/** Topics ordered by how many questions the student missed in them (most first). */
export function weakTopicsFromResults(results: ResultRow[]): WeakTopic[] {
  const byTopic = new Map<string, WeakTopic>();
  for (const r of results) {
    const topic = clean(r.topic);
    if (!topic) continue;
    const qs = (Array.isArray(r.questions) ? r.questions : []) as Array<Record<string, unknown>>;
    const missed = qs.filter((q) => q && q.isCorrect === false).length;
    const key = topic.toLowerCase();
    const cur = byTopic.get(key) ?? { topic, missed: 0, total: 0 };
    cur.missed += missed;
    cur.total += qs.length;
    byTopic.set(key, cur);
  }
  return [...byTopic.values()]
    .filter((t) => t.missed > 0)
    .sort((a, b) => b.missed - a.missed || b.missed / Math.max(1, b.total) - a.missed / Math.max(1, a.total));
}

function resultPercent(r: ResultRow): number {
  const total = Number(r.totalQuestions ?? 0);
  if (total > 0) return (Number(r.score ?? 0) / total) * 100;
  return Number(r.accuracy ?? 0);
}

export function resultBelongsToExam(r: ResultRow, exam: Pick<StudyExamDoc, "subject" | "courseId">, sessionResultIds: Set<string>): boolean {
  if (sessionResultIds.has(r.id)) return true;
  if (exam.courseId && r.courseId === exam.courseId) return true;
  const subject = clean(exam.subject).toLowerCase();
  return Boolean(subject) && clean(r.topic).toLowerCase().includes(subject);
}

// ─── data ────────────────────────────────────────────────────────────────────

export interface CourseLesson {
  title: string;
  done: boolean;
  moduleIndex: number;
  lessonIndex: number;
  number: number;
  theory: string;
}

/** The lessons of a course, in order, from its content JSON. */
export function lessonsFromContent(content: string | null | undefined): CourseLesson[] {
  const lessons: CourseLesson[] = [];
  parseContentSections(content).forEach((section: any, moduleIndex: number) => {
    ((section?.subtopics || []) as any[]).forEach((lesson, lessonIndex) => {
      const number = lessons.length + 1;
      lessons.push({
        title: clean(lesson?.title) || `Lesson ${number}`,
        done: lesson?.done === true,
        moduleIndex,
        lessonIndex,
        number,
        theory: typeof lesson?.theory === "string" ? lesson.theory : "",
      });
    });
  });
  return lessons;
}

export interface StudyUser {
  id: string;
  email: string | null;
  tz: string;
}

export async function loadStudyUser(userId: string): Promise<StudyUser | null> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true, timezone: true } });
  if (!user) return null;
  return { id: userId, email: (user as any).email ?? null, tz: (user as any).timezone || "UTC" };
}

export async function recentResults(userId: string, now: Date, take = 40): Promise<ResultRow[]> {
  const rows = await prisma.quizResult.findMany({
    where: { userId, completed: true, createdAt: { gte: new Date(now.getTime() - 30 * MS_PER_DAY) } },
    orderBy: { createdAt: "desc" },
    take,
    select: { id: true, topic: true, courseId: true, score: true, totalQuestions: true, accuracy: true, createdAt: true, questions: true },
  });
  return (rows ?? []) as unknown as ResultRow[];
}

export interface ExamView {
  id: string;
  subject: string;
  examDate: string;
  courseId: string | null;
  courseTitle: string | null;
  daysLeft: number;
  readiness: number;
  coverage: number;
  accuracy: number;
  today: (PlannedDay & { done: boolean; goal: StudyGoal }) | null;
  plan: PlannedDay[];
}

export interface ExamContext {
  results?: ResultRow[];
  sessions?: StudySessionDoc[];
}

/** Plan + readiness for one exam, from live data. */
export async function buildExamView(user: StudyUser, exam: StudyExamDoc, now: Date, ctx: ExamContext = {}): Promise<ExamView> {
  const today = localDayString(now, user.tz);
  const daysLeft = daysBetween(today, exam.examDate);
  const [results, allSessions, course] = await Promise.all([
    ctx.results ? Promise.resolve(ctx.results) : recentResults(user.id, now),
    ctx.sessions ? Promise.resolve(ctx.sessions) : findCompletedSessions(user.id, {}, 200),
    exam.courseId && user.email
      ? prisma.course.findFirst({
          where: { id: exam.courseId, userEmail: user.email },
          select: { id: true, title: true, mainTopic: true, content: true },
        })
      : Promise.resolve(null),
  ]);
  const sessions = allSessions.filter((s) => s.examId === exam._id);
  const sessionResultIds = new Set(sessions.map((s) => s.quizResultId).filter((x): x is string => Boolean(x)));
  const mine = results.filter((r) => resultBelongsToExam(r, exam, sessionResultIds));
  const weak = weakTopicsFromResults(mine).map((t) => t.topic);

  const lessons = course ? lessonsFromContent(course.content) : [];
  const coverage = lessons.length
    ? lessons.filter((l) => l.done).length / lessons.length
    : Math.min(1, sessions.length / coverageTarget(exam.createdDate || today, exam.examDate));
  const accuracy = weightedAccuracy(mine.map(resultPercent));

  const topics = lessons.length ? lessons.filter((l) => !l.done).map((l) => l.title) : weak.length ? weak : [exam.subject];
  const plan = buildExamPlan({ today, examDate: exam.examDate, subject: exam.subject, topics, weakTopics: weak });

  const doneToday = sessions.find((s) => s.date === today);
  const first = plan[0];
  const todayPlan = first
    ? {
        ...(doneToday ? { ...first, title: doneToday.title, topic: doneToday.topic, minutes: doneToday.minutes } : first),
        done: Boolean(doneToday),
        goal: { type: "exam" as const, examId: exam._id },
      }
    : null;

  return {
    id: exam._id,
    subject: exam.subject,
    examDate: exam.examDate,
    courseId: exam.courseId,
    courseTitle: course ? clean(course.title) || clean(course.mainTopic) || null : null,
    daysLeft,
    readiness: computeReadiness(coverage, accuracy),
    coverage: Math.round(coverage * 100) / 100,
    accuracy: Math.round(accuracy * 100) / 100,
    today: todayPlan,
    plan,
  };
}

// ─── CRUD ────────────────────────────────────────────────────────────────────

export async function createExam(
  userId: string,
  input: { subject: string; examDate: string; courseId?: string | null },
  now: Date = new Date()
): Promise<ExamView> {
  const user = await loadStudyUser(userId);
  if (!user) throw new StudyError(404, "NO_USER", "User not found");
  const subject = clean(input.subject).slice(0, 80);
  if (!subject) throw new StudyError(400, "INVALID_SUBJECT", "subject is required");
  if (!isValidDate(input.examDate)) throw new StudyError(400, "INVALID_DATE", "examDate must be yyyy-MM-dd");
  const today = localDayString(now, user.tz);
  if (daysBetween(today, input.examDate) < 0) throw new StudyError(400, "DATE_IN_PAST", "examDate is in the past");

  let courseId: string | null = null;
  if (input.courseId) {
    const course = user.email
      ? await prisma.course.findFirst({ where: { id: input.courseId, userEmail: user.email }, select: { id: true } })
      : null;
    if (!course) throw new StudyError(404, "COURSE_NOT_FOUND", "Course not found");
    courseId = course.id;
  }

  const existing = await findExams(userId);
  // Same subject + date again (onboarding carry-over retry): return it.
  const dup = existing.find((e) => e.examDate === input.examDate && e.subject.toLowerCase() === subject.toLowerCase());
  if (dup) {
    if (courseId && dup.courseId !== courseId) {
      await updateExam(userId, dup._id, { courseId });
      dup.courseId = courseId;
    }
    return buildExamView(user, dup, now);
  }
  if (existing.filter((e) => daysBetween(today, e.examDate) >= 0).length >= MAX_EXAMS) {
    throw new StudyError(409, "TOO_MANY_EXAMS", `You can track up to ${MAX_EXAMS} exams`);
  }
  const doc: StudyExamDoc = { _id: newId(), userId, subject, examDate: input.examDate, courseId, createdAtMs: now.getTime(), createdDate: today };
  await insertExam(doc);
  return buildExamView(user, doc, now);
}

/** Upcoming exams (nearest first) with plan + readiness. */
export async function listExams(userId: string, now: Date = new Date()): Promise<ExamView[]> {
  const user = await loadStudyUser(userId);
  if (!user) return [];
  const today = localDayString(now, user.tz);
  const exams = (await findExams(userId)).filter((e) => daysBetween(today, e.examDate) >= 0);
  if (exams.length === 0) return [];
  const [results, sessions] = await Promise.all([recentResults(userId, now), findCompletedSessions(userId, {}, 200)]);
  const views: ExamView[] = [];
  for (const exam of exams) views.push(await buildExamView(user, exam, now, { results, sessions }));
  return views;
}

export async function removeExam(userId: string, id: string): Promise<boolean> {
  return deleteExam(userId, id);
}

export async function getExamView(userId: string, id: string, now: Date = new Date()): Promise<ExamView | null> {
  const user = await loadStudyUser(userId);
  if (!user) return null;
  const exam = await findExam(userId, id);
  return exam ? buildExamView(user, exam, now) : null;
}

export interface StudyToday {
  exam: { id: string; subject: string; examDate: string; daysLeft: number; readiness: number } | null;
  session: { minutes: number; title: string; topic: string; done: boolean; goal: StudyGoal } | null;
}

/** Today's planned session for the nearest exam. */
export async function getStudyToday(userId: string, now: Date = new Date()): Promise<StudyToday> {
  const nearest = (await listExamsLight(userId, now))[0];
  if (!nearest) return { exam: null, session: null };
  const view = await buildExamView(nearest.user, nearest.exam, now);
  return {
    exam: { id: view.id, subject: view.subject, examDate: view.examDate, daysLeft: view.daysLeft, readiness: view.readiness },
    session: view.today
      ? { minutes: view.today.minutes, title: view.today.title, topic: view.today.topic, done: view.today.done, goal: view.today.goal }
      : null,
  };
}

async function listExamsLight(userId: string, now: Date): Promise<Array<{ user: StudyUser; exam: StudyExamDoc }>> {
  const user = await loadStudyUser(userId);
  if (!user) return [];
  const today = localDayString(now, user.tz);
  return (await findExams(userId)).filter((e) => daysBetween(today, e.examDate) >= 0).map((exam) => ({ user, exam }));
}
