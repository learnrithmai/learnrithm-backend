/**
 * Exam mode.
 *
 * An exam is { subject, examDate, courseId? }. Everything else is computed on
 * read from the student's real data:
 *
 *  - Daily plan: one session per local day from today to the exam. Each
 *    learning day teaches a different part of the subject: with a linked
 *    course, its unfinished lessons in order; without one, the exam's
 *    syllabus (subtopics written once by the AI when the exam is added, in
 *    teaching order) minus the parts already covered by a finished session.
 *    When there are more parts than days, several share a 45-minute day; when
 *    there are more days than parts, the spare days practise one earlier part
 *    each, weakest first. The last days (2 when ≥ 7 days are left, 1 when
 *    ≥ 2) are mixed revision across the whole subject, and exam day is a
 *    10-minute mixed warm-up.
 *
 *  - Readiness (0–100), from evidence only:
 *        readiness = round(100 × (0.5 × coverage + 0.5 × accuracy × confidence))
 *      coverage    with a course:   lessons done ÷ lessons in the course
 *                  with a syllabus: subtopics covered ÷ subtopics
 *                  otherwise:       finished exam sessions ÷ target, where
 *                                   target = clamp(days from adding the exam
 *                                   to the exam date, 3, 14)
 *      accuracy    recency-weighted mean score (0–1) of the 10 newest quiz
 *                  results from the last 30 days that are evidence for this
 *                  exam: the exit quiz of one of its sessions, a quiz on its
 *                  linked course, or a quiz naming the subject taken after
 *                  the exam was added; weights 1.0, 0.9, … floor 0.1
 *      confidence  min(1, results ÷ 3), so one short quiz cannot claim half
 *                  the score
 *    With no finished session, no such quiz and no finished lesson there is
 *    nothing to measure: readiness is 0 and readinessStatus is
 *    "not_enough_data". Sessions finished too quickly to count
 *    (fullCompletion false) are not evidence of coverage.
 */
import prisma from "@/config/db/prisma";
import { localDayString } from "@/utils/streakEngine";
import { parseContentSections } from "@/services/course/progressSync";
import { generateSyllabus } from "./studyContent";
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
  /** Several topics covered together (a shared day, mixed revision, the warm-up). */
  focus?: string[];
}

export function revisionDays(daysLeft: number): number {
  return daysLeft >= 7 ? 2 : daysLeft >= 2 ? 1 : 0;
}

function unique(list: string[]): string[] {
  const seen = new Set<string>();
  return list.map(clean).filter((t) => t && !seen.has(t.toLowerCase()) && (seen.add(t.toLowerCase()), true));
}

/**
 * One session per day from `today` to the exam. `topics` are what is still to
 * be taught (unfinished lessons, or syllabus parts not covered yet), in
 * order; `allTopics` is everything in the subject and `weakTopics` what the
 * student gets wrong: together they drive practice days and mixed revision.
 */
export function buildExamPlan(input: {
  today: string;
  examDate: string;
  subject: string;
  topics: string[];
  weakTopics: string[];
  allTopics?: string[];
}): PlannedDay[] {
  const daysLeft = daysBetween(input.today, input.examDate);
  if (daysLeft < 0) return [];
  const subject = clean(input.subject) || "your exam";
  const topics = unique(input.topics);
  const weak = unique(input.weakTopics);
  const everything = unique([...weak, ...(input.allTopics ?? []), ...topics]).filter((t) => t.toLowerCase() !== subject.toLowerCase());
  const mixed = (offset: number) =>
    everything.length ? Array.from({ length: Math.min(6, everything.length) }, (_, k) => everything[(offset + k) % everything.length]) : [subject];
  if (daysLeft === 0) {
    return [{ date: input.today, minutes: 10, title: `Exam-day warm-up: ${subject}`, topic: subject, kind: "warmup", focus: mixed(0) }];
  }
  const plan: PlannedDay[] = [];
  const rev = revisionDays(daysLeft);
  const learnDays = Math.max(1, daysLeft - rev);
  const perDay = topics.length > learnDays ? Math.ceil(topics.length / learnDays) : 1;
  const teachingDays = Math.ceil(topics.length / perDay);
  // Spare days go back over one earlier part each: weak ones first, never the part taught the day before.
  const practicePool = everything.length ? everything : [subject];
  for (let i = 0; i < Math.min(daysLeft, MAX_PLAN_DAYS); i++) {
    const date = addDays(input.today, i);
    if (i >= learnDays) {
      const k = i - learnDays;
      const last = i === daysLeft - 1 && rev > 1;
      plan.push({ date, minutes: 25, title: `${last ? "Final mixed revision" : "Mixed revision"}: ${subject}`, topic: subject, kind: "revision", focus: mixed(k * 3) });
      continue;
    }
    const chunk = topics.slice(i * perDay, i * perDay + perDay);
    if (chunk.length === 0) {
      const topic = practicePool[(i - teachingDays) % practicePool.length];
      plan.push({ date, minutes: 25, title: `Practice: ${topic}`, topic, kind: "revision" });
      continue;
    }
    const more = chunk.length - 1;
    plan.push({
      date,
      minutes: perDay > 1 ? 45 : 25,
      title: more > 0 ? `${chunk[0]} + ${more} more` : chunk[0],
      topic: chunk[0],
      kind: "learn",
      ...(more > 0 ? { focus: chunk } : {}),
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
  /** 0–100; 0 with readinessStatus "not_enough_data" until there is something to measure. */
  readiness: number;
  readinessStatus: "ok" | "not_enough_data";
  /** What the score is built from. */
  evidence: { sessions: number; quizzes: number; lessonsDone: number };
  coverage: number;
  accuracy: number;
  /** The parts of the subject the plan walks through (course lessons or the syllabus). */
  topics: string[];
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
  // Sessions finished too quickly to count are not coverage and do not tick today off.
  const sessions = allSessions.filter((s) => s.examId === exam._id && s.fullCompletion !== false);
  const sessionResultIds = new Set(
    allSessions.filter((s) => s.examId === exam._id).map((s) => s.quizResultId).filter((x): x is string => Boolean(x))
  );
  const mine = results.filter((r) => resultBelongsToExam(r, exam, sessionResultIds));
  const weak = weakTopicsFromResults(mine).map((t) => t.topic);
  // Evidence: this exam's own exit quizzes, its course's quizzes, or a quiz on the subject taken since it was added.
  const evidence = mine.filter(
    (r) =>
      sessionResultIds.has(r.id) ||
      Boolean(exam.courseId && r.courseId === exam.courseId) ||
      (r.createdAt != null && new Date(r.createdAt).getTime() >= exam.createdAtMs)
  );

  const lessons = course ? lessonsFromContent(course.content) : [];
  const lessonsDone = lessons.filter((l) => l.done).length;
  const syllabus = lessons.length ? [] : (exam.syllabus ?? []).map(clean).filter(Boolean);
  const coveredSet = new Set(sessions.flatMap((s) => [s.topic, ...(s.covers ?? [])]).map((t) => clean(t).toLowerCase()));
  const uncovered = syllabus.filter((t) => !coveredSet.has(t.toLowerCase()));
  const coverage = lessons.length
    ? lessonsDone / lessons.length
    : syllabus.length
      ? (syllabus.length - uncovered.length) / syllabus.length
      : Math.min(1, sessions.length / coverageTarget(exam.createdDate || today, exam.examDate));
  const accuracy = weightedAccuracy(evidence.map(resultPercent));
  const hasEvidence = sessions.length > 0 || evidence.length > 0 || lessonsDone > 0;

  const allTopics = lessons.length ? lessons.map((l) => l.title) : syllabus;
  const topics = lessons.length ? lessons.filter((l) => !l.done).map((l) => l.title) : syllabus.length ? uncovered : weak.length ? weak : [exam.subject];
  const planInput = { examDate: exam.examDate, subject: exam.subject, topics, weakTopics: weak, allTopics };

  // Once today's session is done the rest of the plan starts tomorrow, so "next" is really what comes next.
  const doneToday = sessions.find((s) => (s.completedDate ?? s.date) === today || s.date === today);
  const plan: PlannedDay[] = doneToday
    ? [
        { date: today, minutes: doneToday.minutes, title: doneToday.title, topic: doneToday.topic, kind: "learn" },
        ...(daysLeft >= 1 ? buildExamPlan({ ...planInput, today: addDays(today, 1) }) : []),
      ]
    : buildExamPlan({ ...planInput, today });
  const first = daysLeft >= 0 ? plan[0] : undefined;
  const todayPlan = first ? { ...first, done: Boolean(doneToday), goal: { type: "exam" as const, examId: exam._id } } : null;

  return {
    id: exam._id,
    subject: exam.subject,
    examDate: exam.examDate,
    courseId: exam.courseId,
    courseTitle: course ? clean(course.title) || clean(course.mainTopic) || null : null,
    daysLeft,
    readiness: hasEvidence ? computeReadiness(coverage, accuracy * Math.min(1, evidence.length / 3)) : 0,
    readinessStatus: hasEvidence ? "ok" : "not_enough_data",
    evidence: { sessions: sessions.length, quizzes: evidence.length, lessonsDone },
    coverage: Math.round(coverage * 100) / 100,
    accuracy: Math.round(accuracy * 100) / 100,
    topics: allTopics,
    today: daysLeft >= 0 ? todayPlan : null,
    plan: daysLeft >= 0 ? plan : [],
  };
}

// ─── syllabus ────────────────────────────────────────────────────────────────

const syllabusRetryAfter = new Map<string, number>();
const SYLLABUS_RETRY_MS = 10 * 60 * 1000;

/**
 * Writes the exam's syllabus once (exams without a linked course). A failed
 * attempt is not retried for ten minutes, so a read never stalls twice.
 */
export async function ensureSyllabus(user: StudyUser, exam: StudyExamDoc, now: Date, timeoutMs = 8000): Promise<void> {
  if (exam.courseId || (exam.syllabus?.length ?? 0) > 0) return;
  if ((syllabusRetryAfter.get(exam._id) ?? 0) > now.getTime()) return;
  const daysLeft = daysBetween(localDayString(now, user.tz), exam.examDate);
  if (daysLeft < 1) return;
  const syllabus = await generateSyllabus(exam.subject, Math.min(10, Math.max(4, daysLeft - revisionDays(daysLeft))), timeoutMs);
  if (syllabus.length === 0) {
    syllabusRetryAfter.set(exam._id, now.getTime() + SYLLABUS_RETRY_MS);
    return;
  }
  exam.syllabus = syllabus;
  await updateExam(user.id, exam._id, { syllabus }).catch(() => {});
}

/** Test hook. */
export function __resetSyllabusRetryForTests(): void {
  syllabusRetryAfter.clear();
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
    await ensureSyllabus(user, dup, now);
    return buildExamView(user, dup, now);
  }
  if (existing.filter((e) => daysBetween(today, e.examDate) >= 0).length >= MAX_EXAMS) {
    throw new StudyError(409, "TOO_MANY_EXAMS", `You can track up to ${MAX_EXAMS} exams`);
  }
  const doc: StudyExamDoc = { _id: newId(), userId, subject, examDate: input.examDate, courseId, createdAtMs: now.getTime(), createdDate: today };
  await insertExam(doc);
  await ensureSyllabus(user, doc, now);
  return buildExamView(user, doc, now);
}

/** Upcoming exams (nearest first) with plan + readiness. */
export async function listExams(userId: string, now: Date = new Date()): Promise<ExamView[]> {
  const user = await loadStudyUser(userId);
  if (!user) return [];
  const today = localDayString(now, user.tz);
  const exams = (await findExams(userId)).filter((e) => daysBetween(today, e.examDate) >= 0);
  if (exams.length === 0) return [];
  // Exams added before syllabuses existed get theirs on first read.
  await Promise.all(exams.map((exam) => ensureSyllabus(user, exam, now, 6000).catch(() => {})));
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
  exam: { id: string; subject: string; examDate: string; daysLeft: number; readiness: number; readinessStatus?: "ok" | "not_enough_data" } | null;
  session: { minutes: number; title: string; topic: string; done: boolean; goal: StudyGoal } | null;
}

/**
 * Today's planned session for the nearest exam. `generate` lets a missing
 * syllabus be written (the app's own request); background callers (widget,
 * push tick) leave it off and never call the AI.
 */
export async function getStudyToday(userId: string, now: Date = new Date(), opts: { generate?: boolean } = {}): Promise<StudyToday> {
  const nearest = (await listExamsLight(userId, now))[0];
  if (!nearest) return { exam: null, session: null };
  if (opts.generate) await ensureSyllabus(nearest.user, nearest.exam, now, 6000).catch(() => {});
  const view = await buildExamView(nearest.user, nearest.exam, now);
  return {
    exam: { id: view.id, subject: view.subject, examDate: view.examDate, daysLeft: view.daysLeft, readiness: view.readiness, readinessStatus: view.readinessStatus },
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
