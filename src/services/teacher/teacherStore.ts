/**
 * Raw-MongoDB storage for the AI Teacher (no Prisma model — same raw-command
 * approach as study_sessions, so prisma/schema.prisma is untouched).
 *
 *   teacher_sessions  _id = uuid    one class: who, what, the conversation, metering
 *   teacher_usage     _id = userId  free taster seconds used, Pro seconds used this month
 */
import { randomUUID } from "crypto";
import prisma from "@/config/db/prisma";
import logger from "@/utils/chalkLogger";

export const TEACHER_SESSIONS = "teacher_sessions";
export const TEACHER_USAGE = "teacher_usage";

export type TeacherMode = "lesson" | "homework" | "exam" | "daily";

export interface TeacherMessage {
  role: "user" | "assistant";
  content: string;
}

export interface TeacherContext {
  /** Lesson / topic the class is about. */
  title: string;
  /** Source material (trimmed lesson theory, exam info …). */
  material: string;
  objective?: string | null;
  keyPoints?: string[];
  subject?: string | null;
  educationLevel?: string | null;
  weaknesses?: string[];
  strengths?: string[];
  teachingHint?: string | null;
  /** Mode-specific extras (exam name, questions …). */
  extra?: Record<string, unknown>;
}

export interface TeacherBilling {
  usedSeconds: number;
  freeSeconds: number;
  proSeconds: number;
  creditsCharged: number;
}

export interface TeacherSessionDoc {
  _id: string;
  userId: string;
  mode: TeacherMode;
  courseId: string | null;
  lessonId: string | null;
  topicId: string | null;
  studentName: string | null;
  voice: { id: string; name: string; language: string; locale: string };
  context: TeacherContext;
  history: TeacherMessage[];
  /** Ids currently on the board (so marks can be validated across turns). */
  boardIds: string[];
  /** Board steps that failed their checks last turn — told to the model next turn. */
  pendingNotes: string[];
  startedAtMs: number;
  lastSeenAtMs: number;
  /** Hard cap for this class, from the allowance at start. */
  capSeconds: number;
  endedAtMs: number | null;
  billing: TeacherBilling | null;
  turns: number;
  expiresAt: Date;
}

export interface TeacherUsageDoc {
  _id: string;
  freeUsedSeconds: number;
  /** yyyy-MM (UTC) the Pro counter belongs to. */
  proMonth: string;
  proUsedSeconds: number;
}

type RunCommand = (cmd: Record<string, unknown>) => Promise<unknown>;
let runCommand: RunCommand = (cmd) => (prisma as unknown as { $runCommandRaw: RunCommand }).$runCommandRaw(cmd);
let indexEnsured = false;

/** Test hook. */
export function __setRunCommandForTests(fn: RunCommand): void {
  runCommand = fn;
  indexEnsured = false;
}

export const newSessionId = (): string => randomUUID();

const SESSION_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const HISTORY_KEEP = 24;

async function ensureIndexes(): Promise<void> {
  if (indexEnsured) return;
  indexEnsured = true;
  try {
    await runCommand({
      createIndexes: TEACHER_SESSIONS,
      indexes: [
        { key: { expiresAt: 1 }, name: "expiresAt_ttl", expireAfterSeconds: 0 },
        { key: { userId: 1, startedAtMs: -1 }, name: "userId_startedAtMs" },
      ],
    });
  } catch (err) {
    indexEnsured = false;
    logger.warn("teacher", `index setup failed: ${err instanceof Error ? err.message : err}`);
  }
}

type Cursor<T> = { cursor?: { firstBatch?: T[] } };

async function find<T>(collection: string, filter: Record<string, unknown>, opts: { sort?: Record<string, 1 | -1>; limit?: number } = {}): Promise<T[]> {
  const res = (await runCommand({ find: collection, filter, ...(opts.sort ? { sort: opts.sort } : {}), limit: opts.limit ?? 50 })) as Cursor<T>;
  return res?.cursor?.firstBatch ?? [];
}

/** Mongo extended JSON for dates inside raw commands. */
const date = (ms: number) => ({ $date: new Date(ms).toISOString() });

export async function createSession(doc: Omit<TeacherSessionDoc, "expiresAt">): Promise<TeacherSessionDoc> {
  await ensureIndexes();
  const full = { ...doc, expiresAt: new Date(doc.startedAtMs + SESSION_RETENTION_MS) };
  await runCommand({ insert: TEACHER_SESSIONS, documents: [{ ...full, expiresAt: date(doc.startedAtMs + SESSION_RETENTION_MS) }] });
  return full;
}

export async function getSession(id: string, userId: string): Promise<TeacherSessionDoc | null> {
  const [doc] = await find<TeacherSessionDoc>(TEACHER_SESSIONS, { _id: id, userId }, { limit: 1 });
  return doc ?? null;
}

export async function openSessionsFor(userId: string): Promise<TeacherSessionDoc[]> {
  return find<TeacherSessionDoc>(TEACHER_SESSIONS, { userId, endedAtMs: null }, { sort: { startedAtMs: -1 }, limit: 10 });
}

/** Append conversation turns (keeping the last few), replace board ids and notes, touch lastSeen. */
export async function recordTurn(
  id: string,
  update: { add: TeacherMessage[]; boardIds: string[]; pendingNotes: string[]; nowMs: number },
): Promise<void> {
  await runCommand({
    update: TEACHER_SESSIONS,
    updates: [
      {
        q: { _id: id, endedAtMs: null },
        u: {
          $push: { history: { $each: update.add, $slice: -HISTORY_KEEP } },
          $set: { boardIds: update.boardIds.slice(-60), pendingNotes: update.pendingNotes.slice(0, 6), lastSeenAtMs: update.nowMs },
          $inc: { turns: 1 },
        },
      },
    ],
  });
}

/** Replace the last assistant message (what the student actually heard before interrupting). */
export async function truncateLastAssistant(id: string, history: TeacherMessage[], heard: string): Promise<TeacherMessage[]> {
  const next = history.slice();
  for (let i = next.length - 1; i >= 0; i--) {
    if (next[i].role === "assistant") {
      next[i] = { role: "assistant", content: `${heard.trim()} … [the student interrupted here]` };
      break;
    }
  }
  await runCommand({ update: TEACHER_SESSIONS, updates: [{ q: { _id: id }, u: { $set: { history: next } } }] });
  return next;
}

export async function touchSession(id: string, nowMs: number): Promise<void> {
  await runCommand({ update: TEACHER_SESSIONS, updates: [{ q: { _id: id, endedAtMs: null }, u: { $set: { lastSeenAtMs: nowMs } } }] });
}

/**
 * Close a session exactly once. Returns false when it was already closed (by a
 * concurrent settle, the next session start or a retry) — billing then is skipped.
 */
export async function closeSession(id: string, endedAtMs: number, billing: TeacherBilling): Promise<boolean> {
  const res = (await runCommand({
    update: TEACHER_SESSIONS,
    updates: [{ q: { _id: id, endedAtMs: null }, u: { $set: { endedAtMs, billing } } }],
  })) as { nModified?: number; n?: number };
  return (res?.nModified ?? 0) > 0;
}

export async function getUsage(userId: string): Promise<TeacherUsageDoc> {
  const [doc] = await find<TeacherUsageDoc>(TEACHER_USAGE, { _id: userId }, { limit: 1 });
  return doc ?? { _id: userId, freeUsedSeconds: 0, proMonth: "", proUsedSeconds: 0 };
}

export async function addUsage(userId: string, add: { freeSeconds: number; proSeconds: number; month: string }): Promise<void> {
  const current = await getUsage(userId);
  const sameMonth = current.proMonth === add.month;
  await runCommand({
    update: TEACHER_USAGE,
    updates: [
      {
        q: { _id: userId },
        u: {
          $set: {
            freeUsedSeconds: current.freeUsedSeconds + add.freeSeconds,
            proMonth: add.month,
            proUsedSeconds: (sameMonth ? current.proUsedSeconds : 0) + add.proSeconds,
          },
        },
        upsert: true,
      },
    ],
  });
}

/* ---------------------------- preferences ---------------------------- */

export const TEACHER_PREFS = "teacher_prefs";

/** The exam a student is preparing for — asked once (onboarding or first oral exam) and remembered. */
export interface TeacherPrefsDoc {
  _id: string;
  /** Exam-bank slug, or null for an exam we have no bank for (then `examName` is what they typed). */
  examSlug: string | null;
  examName: string;
  subjectId: string | null;
  subjectName: string | null;
  updatedAtMs: number;
}

export async function getPrefs(userId: string): Promise<TeacherPrefsDoc | null> {
  const [doc] = await find<TeacherPrefsDoc>(TEACHER_PREFS, { _id: userId }, { limit: 1 });
  return doc ?? null;
}

export async function savePrefs(doc: TeacherPrefsDoc): Promise<void> {
  const { _id, ...rest } = doc;
  await runCommand({ update: TEACHER_PREFS, updates: [{ q: { _id }, u: { $set: rest }, upsert: true }] });
}

export async function setExamResult(id: string, result: { score: number; outOf: number; feedback: string[] }): Promise<void> {
  await runCommand({ update: TEACHER_SESSIONS, updates: [{ q: { _id: id }, u: { $set: { examResult: result } } }] });
}
