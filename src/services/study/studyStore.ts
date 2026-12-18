/**
 * Raw-MongoDB storage for guided study sessions and exams (no Prisma model —
 * same raw-command approach as question_of_the_day / live_activity_tokens).
 *
 *   study_sessions  _id = uuid   one planned/finished guided session
 *   study_exams     _id = uuid   an exam the student is preparing for
 */
import { randomUUID } from "crypto";
import prisma from "@/config/db/prisma";
import logger from "@/utils/chalkLogger";

export const STUDY_SESSIONS_COLLECTION = "study_sessions";
export const STUDY_EXAMS_COLLECTION = "study_exams";

export type StudyMinutes = 10 | 25 | 45;
export type StudyGoalType = "exam" | "course" | "topic";

export interface StudyGoal {
  type: StudyGoalType;
  examId?: string;
  courseId?: string;
  topic?: string;
}

/** A 4-option question with its answer key (server side). */
export interface StudyQuestion {
  id: string;
  question: string;
  options: string[];
  correctIndex: number;
  /** Why the correct option is right. */
  explanation: string;
  /** Per option, in option order: why it is wrong ("" for the correct one or when unknown). */
  optionNotes?: string[];
  /** "missed" = one of the student's own earlier wrong answers, brought back as extra practice. */
  source?: "lesson" | "missed";
}

export interface StudyLessonSection {
  title: string;
  /** A short teaching paragraph. */
  body: string;
  /** The specific facts this section teaches; every question is written from these. */
  keyPoints: string[];
}

export interface StudyLearn {
  /**
   * lesson = a course lesson; notes = a short lesson written for this session
   * (`summary` + `sections`, with every fact repeated flat in `keyPoints` for
   * clients that only render those); review = legacy, no longer produced.
   */
  kind: "lesson" | "review" | "notes";
  estimatedMinutes: number;
  courseId?: string;
  lessonTitle?: string;
  moduleIndex?: number;
  lessonIndex?: number;
  lessonNumber?: number;
  /** First paragraphs of the lesson, or a one-line description. */
  summary?: string;
  cards?: Array<{ question: string; yourAnswer: string | null; correctAnswer: string; explanation: string }>;
  keyPoints?: string[];
  sections?: StudyLessonSection[];
}

export interface StudySummary {
  sessionId: string;
  title: string;
  learnt: string[];
  proveScore: number;
  proveCorrect: number;
  proveTotal: number;
  passed: boolean;
  gaveUp: boolean;
  xp: number;
  streakDays: number;
  /** Full award breakdown (multipliers, coins, level) from services/xp/awardXp. */
  award?: unknown;
  /** Focused minutes as measured by the server (never more than the plan). */
  minutesFocused: number;
  /** Long enough to count as the whole session (see MIN_FULL_SHARE). */
  fullCompletion?: boolean;
  timing?: { plannedMinutes: number; minimumMinutes: number; elapsedSeconds: number; focusedSeconds: number };
  /** `potential` is what the same result pays for the full planned time. */
  xpDetail?: { potential: number; timeShare: number; dailyCapReached: boolean; dailyXpLeft: number };
  streakCounted?: boolean;
  reviewScheduled: boolean;
  review: Array<{
    question: string;
    options: string[];
    correctIndex: number;
    yourIndex: number | null;
    explanation: string;
    /** Why the correct option is right, on its own. */
    correctExplanation?: string;
    /** Why the option they chose is wrong (null when right, unanswered or unknown). */
    whyYoursIsWrong?: string | null;
    optionNotes?: string[];
  }>;
  readiness?: { subject: string; before: number; after: number; daysLeft: number; status?: "ok" | "not_enough_data" };
  nextSession: { title: string; minutes: number; when: "today" | "tomorrow" | "next"; goal: StudyGoal } | null;
}

export interface StudySessionDoc {
  _id: string;
  userId: string;
  planKey: string;
  date: string;
  minutes: StudyMinutes;
  goal: StudyGoal;
  title: string;
  topic: string;
  examId: string | null;
  courseId: string | null;
  learn: StudyLearn;
  practise: StudyQuestion[];
  prove: StudyQuestion[];
  readinessBefore: number | null;
  createdAtMs: number;
  /** When the plan was last handed to the client; the session clock starts here. */
  startedAtMs?: number;
  /** Exam syllabus items this session teaches. */
  covers?: string[];
  completedAtMs: number | null;
  /** Local day of completion. */
  completedDate?: string;
  focusedSeconds?: number;
  /** false = finished too quickly to count as the whole session. */
  fullCompletion?: boolean;
  xp?: number;
  gaveUp: boolean;
  passed: boolean;
  proveScore: number | null;
  quizResultId: string | null;
  summary: StudySummary | null;
}

export interface StudyExamDoc {
  _id: string;
  userId: string;
  subject: string;
  /** Local calendar day of the exam, yyyy-MM-dd. */
  examDate: string;
  courseId: string | null;
  createdAtMs: number;
  /** Local day the exam was added (anchors the no-course coverage target). */
  createdDate: string;
  /** Subtopics of the subject in teaching order (written once, when there is no course). */
  syllabus?: string[];
}

type RunCommand = (cmd: Record<string, unknown>) => Promise<unknown>;
let runCommand: RunCommand = (cmd) => (prisma as any).$runCommandRaw(cmd);
let indexEnsured = false;

/** Test hook. */
export function __setRunCommandForTests(fn: RunCommand): void {
  runCommand = fn;
  indexEnsured = false;
}

export const newId = (): string => randomUUID();

const SESSION_RETENTION_MS = 120 * 24 * 60 * 60 * 1000;

async function ensureIndexes(): Promise<void> {
  if (indexEnsured) return;
  indexEnsured = true;
  try {
    await runCommand({
      createIndexes: STUDY_SESSIONS_COLLECTION,
      indexes: [
        { key: { expiresAt: 1 }, name: "expiresAt_ttl", expireAfterSeconds: 0 },
        { key: { userId: 1, createdAtMs: -1 }, name: "userId_createdAtMs" },
        { key: { userId: 1, planKey: 1 }, name: "userId_planKey" },
      ],
    });
    await runCommand({
      createIndexes: STUDY_EXAMS_COLLECTION,
      indexes: [
        { key: { userId: 1, examDate: 1 }, name: "userId_examDate" },
        { key: { examDate: 1 }, name: "examDate" },
      ],
    });
  } catch (err) {
    logger.warn("Study", `Index ensure failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

type Cursor<T> = { cursor?: { firstBatch?: T[] } };

async function find<T>(collection: string, filter: Record<string, unknown>, opts: { sort?: Record<string, number>; limit?: number } = {}): Promise<T[]> {
  await ensureIndexes();
  const res = (await runCommand({
    find: collection,
    filter,
    ...(opts.sort ? { sort: opts.sort } : {}),
    limit: opts.limit ?? 200,
  })) as Cursor<T>;
  return res?.cursor?.firstBatch ?? [];
}

// ─── sessions ────────────────────────────────────────────────────────────────

export async function insertSession(doc: StudySessionDoc): Promise<void> {
  await ensureIndexes();
  await runCommand({
    insert: STUDY_SESSIONS_COLLECTION,
    documents: [{ ...doc, expiresAt: { $date: new Date(doc.createdAtMs + SESSION_RETENTION_MS).toISOString() } }],
  });
}

export async function findSession(userId: string, id: string): Promise<StudySessionDoc | null> {
  const rows = await find<StudySessionDoc>(STUDY_SESSIONS_COLLECTION, { _id: id, userId }, { limit: 1 });
  return rows[0] ?? null;
}

/** An open (not finished) plan for the same goal + length made today. */
export async function findOpenPlan(userId: string, planKey: string): Promise<StudySessionDoc | null> {
  const rows = await find<StudySessionDoc>(
    STUDY_SESSIONS_COLLECTION,
    { userId, planKey, completedAtMs: null },
    { sort: { createdAtMs: -1 }, limit: 1 }
  );
  return rows[0] ?? null;
}

/** Restart the session clock when an open plan is handed out again. */
export async function touchPlanStart(id: string, startedAtMs: number): Promise<void> {
  await updateSession(id, { startedAtMs });
}

/** The user's finished sessions (given up or not), newest first. */
export async function findRecentFinished(userId: string, limit = 40): Promise<StudySessionDoc[]> {
  return find<StudySessionDoc>(
    STUDY_SESSIONS_COLLECTION,
    { userId, completedAtMs: { $ne: null } },
    { sort: { completedAtMs: -1 }, limit }
  );
}

/** Atomic claim: only the first completion of a session wins. */
export async function claimSessionCompletion(
  userId: string,
  id: string,
  set: Partial<StudySessionDoc>
): Promise<StudySessionDoc | null> {
  const res = (await runCommand({
    findAndModify: STUDY_SESSIONS_COLLECTION,
    query: { _id: id, userId, completedAtMs: null },
    update: { $set: set },
    new: true,
  })) as { value?: StudySessionDoc | null };
  return res?.value ?? null;
}

export async function updateSession(id: string, set: Partial<StudySessionDoc>): Promise<void> {
  await runCommand({ update: STUDY_SESSIONS_COLLECTION, updates: [{ q: { _id: id }, u: { $set: set } }] });
}

/** Finished (not given-up) sessions, newest first. Includes ones too short to count: check `fullCompletion`. */
export async function findCompletedSessions(
  userId: string,
  filter: { examId?: string; date?: string } = {},
  limit = 100
): Promise<StudySessionDoc[]> {
  return find<StudySessionDoc>(
    STUDY_SESSIONS_COLLECTION,
    { userId, completedAtMs: { $ne: null }, gaveUp: false, ...filter },
    { sort: { createdAtMs: -1 }, limit }
  );
}

// ─── exams ───────────────────────────────────────────────────────────────────

export async function insertExam(doc: StudyExamDoc): Promise<void> {
  await ensureIndexes();
  await runCommand({ insert: STUDY_EXAMS_COLLECTION, documents: [doc] });
}

export async function findExams(userId: string): Promise<StudyExamDoc[]> {
  return find<StudyExamDoc>(STUDY_EXAMS_COLLECTION, { userId }, { sort: { examDate: 1 }, limit: 50 });
}

export async function findExam(userId: string, id: string): Promise<StudyExamDoc | null> {
  const rows = await find<StudyExamDoc>(STUDY_EXAMS_COLLECTION, { _id: id, userId }, { limit: 1 });
  return rows[0] ?? null;
}

export async function updateExam(userId: string, id: string, set: Partial<StudyExamDoc>): Promise<void> {
  await runCommand({ update: STUDY_EXAMS_COLLECTION, updates: [{ q: { _id: id, userId }, u: { $set: set } }] });
}

export async function deleteExam(userId: string, id: string): Promise<boolean> {
  const res = (await runCommand({
    delete: STUDY_EXAMS_COLLECTION,
    deletes: [{ q: { _id: id, userId }, limit: 1 }],
  })) as { n?: number };
  return Number(res?.n ?? 0) > 0;
}

/** Every exam on or after `fromDate` (push tick). */
export async function findUpcomingExams(fromDate: string, limit = 5000): Promise<StudyExamDoc[]> {
  return find<StudyExamDoc>(STUDY_EXAMS_COLLECTION, { examDate: { $gte: fromDate } }, { sort: { examDate: 1 }, limit });
}
