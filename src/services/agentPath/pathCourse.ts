/**
 * Jerry's Path — the pure data layer behind the agent's weekly course.
 *
 * The Path IS a real Course row (isAgentPath: true) stored in the same
 * collection as every student course (plan §4), so course lists, quizzes and
 * the avatar tutor pick it up with zero special-casing. AgentPathCourse is the
 * per-student mapping (unique userId) and AgentDecisionLog the audit trail the
 * next week's dossier reads.
 *
 * NO AI lives here — this file never calls a model. Planning and lesson
 * generation happen in the other agentPath modules; they hand us plain data.
 *
 * Plan doc: docs/superpowers/plans/2026-10-10-jerrys-path.md (§3, §4)
 */
import prisma from "@/config/db/prisma";
import logger from "@/utils/chalkLogger";
import type { AgentPathCourse, Prisma } from "@prisma/client";
import type { PathStatus } from "./types";

/** A Path content doc's sections — the same {title, subtopics:[…]} entries the
 *  whole app already reads (see lessonResolver's ContentShape). Subtopics carry
 *  the `done` completion flag (course/adaptive GeneratedSubtopic). */
type RawSection = { subtopics?: unknown } & Record<string, unknown>;

/** The audit row contract — mirrors AgentDecisionLog's fields per types.ts:
 *  diagnosis, planJson (exactly what the model returned), model (always
 *  process.env.OPENAI_MODEL — the caller's job to pass), actionsApplied,
 *  outcomeNote. */
export interface PathDecisionEntry {
  userId: string;
  weekOf: Date;
  diagnosis: string;
  planJson: unknown;
  model: string;
  actionsApplied: unknown;
  outcomeNote?: string | null;
}

/* ------------------------------------------------------------------ *
 * Course lookup
 * ------------------------------------------------------------------ */

/** The student's Path course, or null when they have none. Reads the unique
 *  AgentPathCourse mapping, then the flagged Course row. Status is NOT
 *  filtered here — paused/dismissed gating belongs to the scheduler/executor. */
export async function getPathCourse(userId: string): Promise<{ courseId: string; content: unknown } | null> {
  const mapping = await prisma.agentPathCourse.findUnique({ where: { userId } });
  if (!mapping) return null;

  const course = await prisma.course.findUnique({ where: { id: mapping.courseId } });
  if (!course) return null; // course deleted out from under the mapping

  try {
    return { courseId: course.id, content: JSON.parse(course.content) };
  } catch {
    logger.warning("agentPath", `Path course ${course.id} has unparseable content — returning null`);
    return null; // fail-safe, never feed the pipeline corrupt content
  }
}

/* ------------------------------------------------------------------ *
 * Course creation (first run for a student)
 * ------------------------------------------------------------------ */

/** Student education level → the Course.difficulty string the app stores
 *  (values already in the data: easy | medium | hard | intermediate | …).
 *  Keyword buckets; anything unrecognised (or missing) is medium. */
function difficultyFromLevel(level: string | null | undefined): string {
  const l = (level ?? "").toLowerCase();
  if (/(beginner|primary|elementary|basic|junior)/.test(l)) return "easy";
  if (/(advanced|tertiary|university|senior|expert|higher)/.test(l)) return "hard";
  return "medium";
}

/** The student's own level, as recorded on their most recent generated quiz
 *  (User has no level field; GeneratedQuiz.educationLevel + userId/createdAt
 *  index is the freshest per-student record). Null → caller defaults. */
async function studentLevel(userId: string): Promise<string | null> {
  const quiz = await prisma.generatedQuiz.findFirst({
    where: { userId },
    orderBy: { createdAt: "desc" },
    select: { educationLevel: true },
  });
  return quiz?.educationLevel ?? null;
}

/**
 * Create the Path course for a student: a REGULAR Course row (same fields the
 * course controller writes) flagged isAgentPath: true, plus the unique
 * AgentPathCourse mapping. Returns the new courseId.
 *
 * If a mapping already exists (agent re-creating after a wipe), it is pointed
 * at the new row and the previously-flagged Course loses its marker — exactly
 * one isAgentPath row per student, ever.
 */
export async function createPathCourse(
  userId: string,
  input: { title: string; subject: string; sections: unknown },
): Promise<string> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
  if (!user) throw new Error(`createPathCourse: no user found for ${userId}`);
  const level = await studentLevel(userId);

  const now = new Date();
  const course = await prisma.course.create({
    data: {
      title: input.title, // the actual topic, e.g. "Fractions" — plan §11.1
      content: JSON.stringify({ sections: input.sections }),
      contentType: "json",
      mainTopic: input.subject,
      subtopic: input.subject,
      difficulty: difficultyFromLevel(level),
      userEmail: user.email,
      completed: false,
      progress: BigInt(0),
      isFinalTopic: false,
      isAgentPath: true,
      createdAt: now,
      updatedAt: now,
    },
  });

  const existing = await prisma.agentPathCourse.findUnique({ where: { userId } });
  if (existing && existing.courseId !== course.id) {
    // mapping reuse: unflag the old row so the student never has two Paths.
    // Missing/already-deleted old row must not block creation.
    try {
      await prisma.course.update({ where: { id: existing.courseId }, data: { isAgentPath: false } });
    } catch {
      logger.warning("agentPath", `old path course ${existing.courseId} not found — skipped unflag for ${userId}`);
    }
  }
  // Upsert handles the create-vs-reuse branch and any concurrent first create.
  // Only courseId moves; status/examDate/lastRunAt are left as they are.
  await prisma.agentPathCourse.upsert({
    where: { userId },
    create: { userId, courseId: course.id, status: "active" },
    update: { courseId: course.id },
  });

  logger.info("agentPath", `created path course ${course.id} for ${userId.slice(0, 8)}… "${input.title}"`);
  return course.id;
}

/* ------------------------------------------------------------------ *
 * Weekly rebuild
 * ------------------------------------------------------------------ */

/**
 * Replace the Path course's `content` JSON with a fresh {sections} doc — the
 * weekly evolution. Progress fields (course.progress, subtopic `done` flags as
 * the CALLER passes them) are written exactly as given: carry-over of
 * completions is done by carryOverCompletion BEFORE calling this.
 */
export async function rebuildPathContent(userId: string, sections: unknown): Promise<void> {
  const mapping = await prisma.agentPathCourse.findUnique({ where: { userId } });
  if (!mapping) throw new Error(`rebuildPathContent: no AgentPathCourse mapping for ${userId} — create the Path first`);

  await prisma.course.update({
    where: { id: mapping.courseId },
    data: { content: JSON.stringify({ sections }), updatedAt: new Date() },
  });
  logger.info("agentPath", `rebuilt path content for ${userId.slice(0, 8)}… (course ${mapping.courseId})`);
}

/* ------------------------------------------------------------------ *
 * Progress carry-over (pure)
 * ------------------------------------------------------------------ */

/** Accepts either the `{sections:[…]}` content doc or the bare legacy array of
 *  sections (web-created courses — same leniency as lessonResolver). */
function sectionsArray(sections: unknown): RawSection[] | null {
  if (Array.isArray(sections)) return sections as RawSection[];
  if (sections && typeof sections === "object" && Array.isArray((sections as { sections?: unknown }).sections)) {
    return (sections as { sections: RawSection[] }).sections;
  }
  return null;
}

function subtopicsOf(section: RawSection): Record<string, unknown>[] {
  return Array.isArray(section.subtopics) ? (section.subtopics as Record<string, unknown>[]) : [];
}

/** Completed when any completion flag is set — `done` (adaptive engine) or a
 *  legacy `completed`/`isDone`. */
function isCompleted(sub: Record<string, unknown>): boolean {
  return sub.done === true || sub.completed === true || sub.isDone === true;
}

const normalizeTitle = (title: unknown): string | null =>
  typeof title === "string" && title.trim() !== "" ? title.trim().toLowerCase() : null;

/**
 * Copy completions from last week's Path onto this week's rebuild.
 *
 * A new subtopic is marked `done: true` when an OLD subtopic with the same
 * normalized title (trim + lowercase) was completed; everything else —
 * including brand-new lessons — starts `done: false`. Matching is by subtopic
 * title only, so lessons that moved between sections keep their progress, and
 * section titles may change freely.
 *
 * Pure: inputs are never mutated. The returned value mirrors the SHAPE of
 * `newSections` ({sections:[…]} doc in → doc out; bare array in → array out).
 * Unrecognised shapes pass through untouched (fail-safe).
 */
export function carryOverCompletion(oldSections: unknown, newSections: unknown): unknown {
  const newArr = sectionsArray(newSections);
  if (!newArr) return newSections;

  const completedTitles = new Set<string>();
  for (const section of sectionsArray(oldSections) ?? []) {
    for (const sub of subtopicsOf(section)) {
      const t = normalizeTitle(sub?.title);
      if (t && isCompleted(sub)) completedTitles.add(t);
    }
  }

  const rebuilt = structuredClone(newArr) as Record<string, unknown>[];
  for (const section of rebuilt) {
    for (const sub of subtopicsOf(section)) {
      const t = normalizeTitle(sub?.title);
      if (!t) continue; // malformed subtopic — leave untouched
      sub.done = completedTitles.has(t);
    }
  }
  return Array.isArray(newSections) ? rebuilt : { sections: rebuilt };
}

/* ------------------------------------------------------------------ *
 * Decision log (audit + next week's dossier input)
 * ------------------------------------------------------------------ */

/** Persist one week's plan exactly as the model returned it. */
export async function appendDecisionLog(entry: PathDecisionEntry): Promise<void> {
  await prisma.agentDecisionLog.create({
    data: {
      userId: entry.userId,
      weekOf: entry.weekOf,
      diagnosis: entry.diagnosis,
      planJson: entry.planJson as Prisma.InputJsonValue,
      model: entry.model,
      actionsApplied: entry.actionsApplied as Prisma.InputJsonValue,
      outcomeNote: entry.outcomeNote ?? null,
    },
  });
}

/**
 * The agent's decision for the week starting at `weekOf` (or null). Matches any
 * log whose weekOf falls within the 7 days from `weekOf`, newest first — so a
 * canonical Monday date and a mid-week append both resolve.
 */
export async function getDecisionLog(userId: string, weekOf: Date) {
  const weekEnd = new Date(weekOf.getTime() + 7 * 24 * 60 * 60 * 1000);
  return prisma.agentDecisionLog.findFirst({
    where: { userId, weekOf: { gte: weekOf, lt: weekEnd } },
    orderBy: { weekOf: "desc" },
  });
}

/* ------------------------------------------------------------------ *
 * Mapping row status / record
 * ------------------------------------------------------------------ */

/** active | paused | dismissed — dismissed means the agent stops touching this
 *  student entirely (plan §11.3). Throws P2025 if there is no mapping row. */
export async function setPathStatus(userId: string, status: PathStatus): Promise<void> {
  await prisma.agentPathCourse.update({ where: { userId }, data: { status } });
}

/** The raw AgentPathCourse mapping row, or null when the student has no Path. */
export async function getAgentPathRecord(userId: string): Promise<AgentPathCourse | null> {
  return prisma.agentPathCourse.findUnique({ where: { userId } });
}
