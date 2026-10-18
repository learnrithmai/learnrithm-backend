/**
 * Jerry's Path — buildDossier: assembles the per-student weekly dossier the
 * planner model reasons over. PURE DATA — no AI calls here (Stream J2).
 *
 * Contract: ./types.ts `Dossier`. Plan doc: docs/superpowers/plans/2026-10-10-jerrys-path.md
 *
 * Swallow-safe per field, mirroring avatar-controller's learnerContextOrNull:
 * one failing source (activity feed, progress row, courses, …) must never kill
 * the dossier — it degrades to a null/[]/0 fallback and logs a warning. The ONE
 * exception is the missing User row: student identity is the dossier's spine,
 * so a bad userId throws instead of fabricating a dossier for nobody.
 */
import prisma from "@/config/db/prisma";
import logger from "@/utils/chalkLogger";
import type { Dossier, DossierMissedQuestion, DossierPathOutline } from "./types";

const MAX_QUIZ_EVENTS = 20;
const MAX_MISSED_PER_QUIZ = 10;
const MAX_TUTOR_SESSIONS = 10;
const MAX_INTERESTS = 5;
const DAY_MS = 86_400_000;

// ── small pure helpers ────────────────────────────────────────────────────────

/** BigInt-safe numeric coercion (the prisma client extension already converts
 *  BigInt → number, but rows from other paths may still carry bigint). */
function toNum(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** Count distinct UTC calendar days in a list of dates (ignore invalid values). */
function distinctUtcDays(dates: (Date | null | undefined)[]): number {
  const days = new Set<string>();
  for (const dt of dates) {
    if (dt instanceof Date && !Number.isNaN(dt.getTime())) days.add(dt.toISOString().slice(0, 10));
  }
  return days.size;
}

/** First course (most recent first) whose metadata actually carries the field. */
function firstCourseMeta(courses: CourseLite[], key: "educationLevel" | "curriculum"): string | null {
  for (const c of courses) {
    const v = c?.metadata?.[key];
    if (v != null && v !== "") return v;
  }
  return null;
}

/** Non-blank string preference: declared value wins, else the fallback source. */
function prefer(declared: unknown, fallback: string | null | undefined): string | null {
  if (typeof declared === "string" && declared.trim() !== "") return declared;
  return fallback ?? null;
}

async function safe<T>(label: string, fallback: T, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    logger.warn(
      "agentPath",
      `dossier.${label} failed (continuing without): ${err instanceof Error ? err.message : String(err)}`
    );
    return fallback;
  }
}

// ── per-source rows (structural — no @prisma/client imports needed) ──────────

interface CourseLite {
  mainTopic: string;
  metadata: { educationLevel?: string | null; curriculum?: string | null } | null;
}

interface FailedConceptLite {
  question: string;
  userAnswer: string | null;
  correctAnswer: string | null;
  explanation: string | null;
}

// ── Path outline shaping ──────────────────────────────────────────────────────

/**
 * Shape a Path course's `Course.content` into DossierPathOutline (titles only).
 * Accepts the raw JSON string (pinned J1 contract) OR an already-parsed object
 * (what pathCourse.ts as landed actually returns). Normalizes all three content
 * shapes the apps save, mirroring topicCreationService:
 *   { sections: [...] }        — mobile app
 *   [ { title, subtopics } ]   — bare array (web app)
 *   { [mainTopic]: [...] }     — mainTopic-keyed map (legacy web)
 * Returns null for anything unparseable / section-less.
 */
export function shapePathOutline(courseId: string, content: string | object): DossierPathOutline | null {
  let parsed: unknown = content;
  if (typeof content === "string") {
    try {
      parsed = JSON.parse(content);
    } catch {
      return null;
    }
  }

  let sections: unknown = null;
  let title = "";
  if (Array.isArray(parsed)) {
    sections = parsed;
  } else if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.sections)) sections = obj.sections;
    title = typeof obj.title === "string" ? obj.title : typeof obj.courseName === "string" ? obj.courseName : "";
    if (!sections) {
      const firstArray = Object.values(obj).find((v) => Array.isArray(v));
      if (firstArray) sections = firstArray;
    }
  }
  if (!Array.isArray(sections)) return null;

  return {
    courseId,
    title,
    sections: (sections as Record<string, unknown>[]).map((s) => {
      const lessons = Array.isArray(s?.subtopics) ? (s.subtopics as Record<string, unknown>[]) : [];
      const titled = lessons.map((l) => ({ title: typeof l?.title === "string" ? l.title : "", done: l?.done === true || l?.completed === true || l?.isDone === true }));
      return {
        title: typeof s?.title === "string" ? s.title : "",
        lessonTitles: titled.map((l) => l.title).filter(Boolean),
        doneFlags: titled.filter((l) => Boolean(l.title)).map((l) => l.done),
      };
    }),
  };
}

/**
 * Stream J1 owns ./pathCourse. Landed signature: getPathCourse(userId):
 * Promise<{ courseId: string; content: unknown } | null> — content is ALREADY
 * PARSED (J1 JSON.parses Course.content before returning), so shapePathOutline
 * accepts both the pinned raw-string contract and a parsed object. Imported
 * dynamically so an absent module / failed lookup degrades to `path: null`
 * (→ "the agent must CREATE the Path") instead of crashing.
 */
async function getPathOutline(userId: string): Promise<DossierPathOutline | null> {
  try {
    // @ts-ignore -- Stream J1 owns pathCourse.ts; pinned signature getPathCourse(userId) → {courseId, content} | null
    const { getPathCourse } = await import("./pathCourse");
    const res = await getPathCourse(userId);
    if (!res) return null;
    return shapePathOutline(res.courseId, res.content);
  } catch (err) {
    logger.warn(
      "agentPath",
      `dossier.path failed (continuing without): ${err instanceof Error ? err.message : String(err)}`
    );
    return null;
  }
}

// ── the dossier ───────────────────────────────────────────────────────────────

export async function buildDossier(userId: string): Promise<Dossier> {
  // Spine: without the student row there is nothing to dossier. Everything
  // below this line is swallow-safe.
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw new Error(`buildDossier: user ${userId} not found`);

  // Window anchor: the LATEST decision log (last week's run), else last 7 days.
  const lastLog = await safe("lastWeekSnapshot", null, () =>
    prisma.agentDecisionLog.findFirst({ where: { userId }, orderBy: { weekOf: "desc" } })
  );
  const since = lastLog?.weekOf ?? new Date(Date.now() - 7 * DAY_MS);

  // Independent sources — concurrent, each individually swallow-safe.
  const [quizRows, tutorRows, progressRow, pathCourseRow, onboardingRow, recentCourses] = await Promise.all([
    safe("quizEvents", [] as never, () =>
      prisma.quizResult.findMany({
        where: { userId, createdAt: { gte: since } },
        orderBy: { createdAt: "desc" },
        take: MAX_QUIZ_EVENTS,
      })
    ),
    safe("tutorSessions", [] as never, () =>
      prisma.tutorSessionSummary.findMany({
        where: { userId, createdAt: { gte: since } },
        orderBy: { createdAt: "desc" },
        take: MAX_TUTOR_SESSIONS,
      })
    ),
    safe("engagement.streak", null, () =>
      prisma.userProgress.findUnique({ where: { userId }, select: { currentStreak: true, lastActive: true } })
    ),
    safe("pathCourse", null, () =>
      prisma.agentPathCourse.findUnique({ where: { userId }, select: { examDate: true, courseId: true } })
    ),
    safe("onboardingContext", null, () =>
      prisma.userOnboardingContext.findUnique({
        where: { userId },
        select: { subject: true, educationLevel: true, curriculum: true, country: true, interests: true },
      })
    ),
    safe("interests", [] as CourseLite[], () =>
      prisma.course.findMany({
        // userEmail, not the Json-typed Course.userId — house pattern (course-controller)
        where: { userEmail: user.email },
        select: { mainTopic: true, metadata: true },
        orderBy: { createdAt: "desc" },
        take: 20,
      })
    ),
  ]);

  // daysActiveLastWeek: distinct active days from the activity feed; if that
  // source itself fails, approximate from the quiz-activity spread.
  let daysActiveLastWeek: number;
  try {
    const activityRows = await prisma.userActivityEvent.findMany({
      where: { userId, occurredAt: { gte: since } },
      select: { occurredAt: true },
    });
    daysActiveLastWeek = distinctUtcDays(activityRows.map((r) => r.occurredAt));
  } catch (err) {
    logger.warn(
      "agentPath",
      `dossier.engagement activity feed failed (approximating from quiz dates): ${err instanceof Error ? err.message : String(err)}`
    );
    daysActiveLastWeek = distinctUtcDays(
      (quizRows as unknown as { createdAt: string | Date }[]).map((q) => new Date(q.createdAt))
    );
  }

  // streakDays: UserProgress is the streak source of truth.
  const streakDays = progressRow?.currentStreak != null ? toNum(progressRow.currentStreak) : null;

  // daysSinceLastActive: newest anchor available (progress → lastLogin → createdAt —
  // the User row guarantees at least lastLogin).
  const lastActiveAnchor: Date =
    progressRow?.lastActive ?? (user.lastLogin as Date) ?? (user.createdAt as Date) ?? new Date(0);
  const daysSinceLastActive = Math.max(0, Math.floor((Date.now() - lastActiveAnchor.getTime()) / DAY_MS));

  // quizEvents with missed-question evidence (failedConcepts), capped.
  const quizEvents = (quizRows as unknown as (typeof quizRows)[number][]).slice(0, MAX_QUIZ_EVENTS).map((row) => ({
    quizId: String(row.id),
    courseId: row.courseId ?? null,
    topic: row.topic ?? "",
    score: toNum(row.score),
    total: toNum(row.totalQuestions),
    takenAt: new Date(row.createdAt as unknown as string | Date).toISOString(),
    missedQuestions: ((row as unknown as { failedConcepts?: FailedConceptLite[] }).failedConcepts ?? [])
      .slice(0, MAX_MISSED_PER_QUIZ)
      .map(
        (fc): DossierMissedQuestion => ({
          question: fc.question,
          userAnswer: fc.userAnswer ?? null,
          correctAnswer: fc.correctAnswer ?? null,
          explanation: fc.explanation ?? null,
        })
      ),
  }));


  // ── Subject focus: coherence anchor ──────────────────────────────────────
  // The Path course defines the subject scope of the weekly rebuild. Without
  // this anchor, a student with quizzes across many subjects got an email
  // citing one subject's miss while the course was about another ("you
  // missed blanching vegetables… so here's Introduction to Programming").
  // Anchor = the Path course's own subject (its linked Course.mainTopic);
  // first run (no Path course) = the topic with the most missed questions.
  // Only anchor-subject evidence reaches the planner.
  const pathCourseCourseId =
    (pathCourseRow as { courseId?: string | null } | null)?.courseId ?? null;
  let anchorCourseTopic: string | null = null;
  if (pathCourseCourseId) {
    const anchorCourse = await safe("anchorCourse", null, () =>
      prisma.course.findUnique({
        where: { id: pathCourseCourseId },
        select: { mainTopic: true },
      })
    );
    anchorCourseTopic = anchorCourse?.mainTopic ?? null;
  }

  const STOP_TOKENS = new Set([
    "the", "and", "for", "with", "introduction", "intro", "basics", "basic",
    "guide", "course", "lesson", "lessons", "fundamentals", "your", "into",
  ]);
  const tokensOf = (label: string): string[] =>
    label
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 4 && !STOP_TOKENS.has(t));

  let subjectFocus: string;
  let anchorTokens: Set<string>;
  if (anchorCourseTopic) {
    subjectFocus = anchorCourseTopic;
    anchorTokens = new Set(tokensOf(anchorCourseTopic));
  } else {
    // First run (no Path course): dominant weakness wins — the topic with
    // the most missed questions in the window (weight 1 when a quiz has none).
    const weightByTopic = new Map<string, number>();
    for (const q of quizEvents) {
      const w = q.missedQuestions.length || 1;
      weightByTopic.set(q.topic, (weightByTopic.get(q.topic) ?? 0) + w);
    }
    let best: string | null = null;
    let bestWeight = -1;
    for (const [topic, w] of weightByTopic) {
      if (w > bestWeight) {
        best = topic;
        bestWeight = w;
      }
    }
    subjectFocus = best ?? "";
    anchorTokens = new Set(tokensOf(subjectFocus));
  }

  const matchesAnchor = (q: (typeof quizEvents)[number]): boolean => {
    if (pathCourseCourseId && q.courseId === pathCourseCourseId) return true;
    for (const t of tokensOf(q.topic)) {
      if (anchorTokens.has(t)) return true;
    }
    return false;
  };
  const focusedQuizEvents =
    anchorTokens.size === 0 ? quizEvents : quizEvents.filter(matchesAnchor);

  // tutorSessions, capped.
  const tutorSessions = tutorRows
    .slice(0, MAX_TUTOR_SESSIONS)
    .filter((row) => !pathCourseCourseId || row.courseId === pathCourseCourseId)
    .map((row) => ({
      courseId: row.courseId ?? null,
      lessonId: row.lessonId ?? null,
      summary: row.summary,
      at: new Date(row.createdAt as unknown as string | Date).toISOString(),
    }));

  // interests: the student's DECLARED onboarding interests lead (stated intent
  // beats inference), then recent courses' mainTopic values fill the rest —
  // deduped in that order, top 5.
  const interests: string[] = [];
  const pushInterest = (raw: unknown): void => {
    const topic = typeof raw === "string" ? raw.trim() : "";
    if (topic && !interests.includes(topic)) interests.push(topic);
  };
  for (const i of onboardingRow?.interests ?? []) {
    if (interests.length >= MAX_INTERESTS) break;
    pushInterest(i);
  }
  for (const c of recentCourses as unknown as CourseLite[]) {
    if (interests.length >= MAX_INTERESTS) break;
    pushInterest(c?.mainTopic);
  }

  // educationLevel / curriculum / country: the onboarding context is the
  // student's declared self-description and wins per field; the course-
  // metadata source (first-created, onboarding-era course) and the User row
  // remain the fallbacks for students who never filled it in.
  const courses = recentCourses as unknown as CourseLite[];
  const educationLevel = prefer(onboardingRow?.educationLevel, firstCourseMeta(courses, "educationLevel"));
  const curriculum = prefer(onboardingRow?.curriculum, firstCourseMeta(courses, "curriculum"));
  const country = prefer(onboardingRow?.country, user.country);

  const path = await getPathOutline(userId);

  // Precomputed trend — the pivot signal. quizEvents are newest-first, so the
  // score line reads "newest → oldest". The freshest missed-question snippets
  // sit right next to the trajectory so a NEW weakness (different from the
  // prior diagnosis) is visible as data, not something the model must compute.
  const scoreLine = quizEvents
    .slice(0, 6)
    .map((q) => `${q.score}/${q.total}`)
    .join(" → ");
  const freshestMisses = quizEvents[0]?.missedQuestions.slice(0, 3) ?? [];
  const trend = quizEvents.length
    ? `Scores newest→oldest: ${scoreLine}. The NEWEST missed questions are: ${freshestMisses
        .map((m) => `"${m.question.slice(0, 90)}" (they answered: ${m.userAnswer ?? "?"})`)
        .join("; ")}. Compare these against lastWeekSnapshot's old diagnosis — if they no longer match, the student has changed: acknowledge it and pivot.`
    : "No quizzes in the window yet.";

  return {
    lastWeekSnapshot: lastLog
      ? {
          diagnosis: lastLog.diagnosis,
          planSummary: JSON.stringify(lastLog.planJson).slice(0, 500),
          outcomeNote: lastLog.outcomeNote ?? null,
        }
      : null,
    student: {
      userId,
      name: user.name,
      email: user.email,
      country,
      educationLevel: educationLevel ?? null,
      curriculum: curriculum ?? null,
    },
    interests,
    engagement: { daysActiveLastWeek, streakDays, daysSinceLastActive },
    quizEvents: focusedQuizEvents,
    subjectFocus,
    trend,
    tutorSessions,
    path,
    examDate: pathCourseRow?.examDate ? new Date(pathCourseRow.examDate as unknown as string | Date).toISOString() : null,
  };
}
