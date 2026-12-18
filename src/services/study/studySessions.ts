/**
 * Guided study sessions: Goal → Learn → Practise → Prove → Next.
 *
 * `planStudySession` builds a session from the student's real data:
 *   - exam   → today's planned session for that exam (see studyExams.ts)
 *   - course → the next unfinished lesson of the course
 *   - topic  → the given topic, or their weakest one (lowest ConceptMastery,
 *              otherwise the topic with the most missed quiz questions)
 * Every goal gets a real lesson: the course lesson itself, or a short one
 * written for the session and sized to its length (see studyContent.ts).
 * Practise and the exit quiz are written from that lesson only, so nothing is
 * asked that was not taught. The student's own missed questions on the topic
 * shape the lesson and come back as a few extra practice questions at the
 * end (never shown with their answers first). Options are shuffled on the
 * server and the exit quiz's answer key never leaves it. An unfinished plan
 * for the same goal, length and day is returned as-is (no second generation).
 *
 * `completeStudySession` grades the exit quiz and measures the time itself:
 *     focused = min(plan minutes, time since the plan was handed out — or
 *               since the student's previous session ended, if later —,
 *               the client's own focus timer when it reports one)
 * Passing the exit quiz early is allowed (it is what unlocks the phone) but
 * pays for the time actually spent:
 *     xp = round((base(10 min → 10, 25 → 30, 45 → 60) × (passed ? 1 : 0.5)
 *                 + 5 per correct exit-quiz answer) × focused ÷ plan minutes)
 * for at most MAX_PAID_SESSIONS_PER_DAY paying sessions per local day. That
 * amount is the BASE handed to services/xp/awardXp, which adds the streak
 * bonus, the day's first-session 2x and double XP, then applies the app-wide
 * daily soft cap (the only XP cap). A session counts as a full completion (lesson
 * marked done, exam coverage, "Complete a Lesson") from MIN_FULL_SHARE of the
 * planned time; from MIN_COUNT_SECONDS it counts for the streak and study
 * time. The exit quiz is saved as a QuizResult either way (spaced review).
 * Giving up forfeits the XP and does not count for anything.
 */
import prisma from "@/config/db/prisma";
import logger from "@/utils/chalkLogger";
import openaiService from "@/services/openai/openaiService";
import { applyStreakAdvanceOnActivity } from "@/services/streakService";
import { recordEvent } from "@/services/activityService";
import { ActivityEventType } from "@/notifications/constants";
import { localDayString } from "@/utils/streakEngine";
import { awardStudySessionXp, XpAwardResult } from "@/services/xp/awardXp";
import { XP_ECONOMY } from "@/config/xpEconomy";
import { newUserProgressCreate } from "@/utils/userProgressDefaults";
import { toCandidate } from "@/services/quiz/questionOfTheDay";
import { lessonTeaser } from "@/services/course/courseAccess";
import { syncSubtopicCompletion } from "@/services/course/progressSync";
import { applyDailyTask } from "@/controllers/daily-task-controller";
import { Lesson, Rng, buildStudyPack, shuffleQuestions, validateQuestions } from "./studyContent";
import {
  StudyGoal,
  StudyLearn,
  StudyMinutes,
  StudyQuestion,
  StudySessionDoc,
  StudySummary,
  claimSessionCompletion,
  findExam,
  findOpenPlan,
  findRecentFinished,
  findSession,
  insertSession,
  newId,
  touchPlanStart,
  updateSession,
} from "./studyStore";
import {
  CourseLesson,
  ResultRow,
  StudyError,
  StudyUser,
  buildExamView,
  ensureSyllabus,
  lessonsFromContent,
  loadStudyUser,
  recentResults,
  weakTopicsFromResults,
} from "./studyExams";

export const STUDY_MINUTES: readonly StudyMinutes[] = [10, 25, 45];
export const PASS_MARK = 0.6;
export const XP_PER_CORRECT = 5;
const XP_BASE: Record<StudyMinutes, number> = { 10: 10, 25: 30, 45: 60 };
/** [practise, prove] question counts per session length. */
const QUESTION_COUNTS: Record<StudyMinutes, [number, number]> = { 10: [3, 3], 25: [5, 4], 45: [8, 5] };
const MIN_PROVE = 3;
/** How many of the student's own missed questions come back as extra practice. */
const EXTRA_MISSED: Record<StudyMinutes, number> = { 10: 1, 25: 2, 45: 3 };
/** Share of the planned time after which a session counts as done in full. */
export const MIN_FULL_SHARE = 0.5;
/** Shortest session that counts for the streak and study time. */
export const MIN_COUNT_SECONDS = 60;
/** Same number as the app-wide daily soft cap (config/xpEconomy.ts): one rule for every XP source. */
export const DAILY_XP_CAP = XP_ECONOMY.softCap.fullUntil;
export const MAX_PAID_SESSIONS_PER_DAY = 6;
/** An open plan asked for again after this long is a fresh start, not a re-render. */
const RESTART_AFTER_MS = 30 * 60 * 1000;

export const minimumMinutes = (minutes: number): number => Math.ceil(minutes * MIN_FULL_SHARE);

function clean(s: unknown): string {
  return String(s ?? "").replace(/\s+/g, " ").trim();
}

// ─── pure helpers ────────────────────────────────────────────────────────────

/** XP for a finished session; `timeShare` is focused time ÷ planned time (see the module doc). */
export function computeSessionXp(minutes: number, passed: boolean, correct: number, gaveUp = false, timeShare = 1): number {
  if (gaveUp) return 0;
  const base = XP_BASE[minutes as StudyMinutes] ?? 0;
  const full = Math.round(base * (passed ? 1 : 0.5)) + XP_PER_CORRECT * Math.max(0, Math.floor(correct));
  const share = Math.min(1, Math.max(0, Number.isFinite(timeShare) ? timeShare : 0));
  return Math.round(full * share);
}

export interface SessionTiming {
  elapsedSeconds: number;
  focusedSeconds: number;
  /** focused ÷ planned, 0–1. */
  timeShare: number;
  fullCompletion: boolean;
  counted: boolean;
}

/**
 * Time credited to a session. The clock starts when the plan was handed out,
 * or when the student's previous session ended if that is later (two plans
 * cannot be "studied" at once). The client's timer can only lower it.
 */
export function measureSession(input: {
  minutes: number;
  startedAtMs: number;
  nowMs: number;
  previousEndMs?: number | null;
  clientMinutes?: number | null;
  gaveUp?: boolean;
}): SessionTiming {
  const start = Math.max(input.startedAtMs, input.previousEndMs ?? 0);
  const elapsedSeconds = Math.max(0, Math.floor((input.nowMs - start) / 1000));
  const planned = input.minutes * 60;
  const client = Number(input.clientMinutes);
  const focusedSeconds = Math.min(planned, elapsedSeconds, Number.isFinite(client) && client > 0 ? Math.round(client * 60) : Infinity);
  const gaveUp = Boolean(input.gaveUp);
  return {
    elapsedSeconds,
    focusedSeconds,
    timeShare: planned > 0 ? focusedSeconds / planned : 0,
    fullCompletion: !gaveUp && focusedSeconds >= minimumMinutes(input.minutes) * 60,
    counted: !gaveUp && focusedSeconds >= MIN_COUNT_SECONDS,
  };
}

/**
 * Study's own daily rule is the number of paying sessions. The XP amount is
 * NOT clamped here any more: the app-wide daily soft cap in services/xp
 * (full value to DAILY_XP_CAP, then 50%, then 20%) is the one XP rule.
 * `left` = XP still paid at full value today (0 once the sessions are used up).
 */
export function applyDailyXpCap(earned: number, paidToday: number[]): { xp: number; capReached: boolean; left: number } {
  const paid = paidToday.filter((n) => n > 0);
  const spent = paid.reduce((a, b) => a + b, 0);
  const sessionsUsed = paid.length >= MAX_PAID_SESSIONS_PER_DAY;
  const xp = sessionsUsed ? 0 : Math.max(0, earned);
  const lastSession = paid.length + (xp > 0 ? 1 : 0) >= MAX_PAID_SESSIONS_PER_DAY;
  return { xp, capReached: xp < earned || spent + xp > DAILY_XP_CAP, left: lastSession ? 0 : Math.max(0, DAILY_XP_CAP - spent - xp) };
}

export interface Grade {
  correct: number;
  answered: number;
  total: number;
  /** 0–100. */
  score: number;
  passed: boolean;
  perQuestion: Array<{ yourIndex: number | null; isCorrect: boolean }>;
}

export function gradeProve(prove: StudyQuestion[], answers: unknown): Grade {
  const list = Array.isArray(answers) ? answers : [];
  const perQuestion = prove.map((q, i) => {
    const raw = list[i];
    const yourIndex = Number.isInteger(raw) && (raw as number) >= 0 && (raw as number) < q.options.length ? (raw as number) : null;
    return { yourIndex, isCorrect: yourIndex === q.correctIndex };
  });
  const correct = perQuestion.filter((p) => p.isCorrect).length;
  const total = prove.length;
  return {
    correct,
    answered: perQuestion.filter((p) => p.yourIndex != null).length,
    total,
    score: total > 0 ? Math.round((correct / total) * 100) : 0,
    passed: total > 0 && correct / total >= PASS_MARK,
    perQuestion,
  };
}

export function splitMinutes(minutes: number): { learn: number; practise: number; prove: number } {
  const learn = Math.max(1, Math.round(minutes * 0.4));
  const prove = Math.max(1, Math.round(minutes * 0.25));
  return { learn, practise: Math.max(1, minutes - learn - prove), prove };
}

const topicsMatch = (a: string, b: string) => {
  const x = clean(a).toLowerCase();
  const y = clean(b).toLowerCase();
  return Boolean(x && y) && (x === y || x.includes(y) || y.includes(x));
};

type Missed = StudyQuestion & { yourAnswer: string | null };

/** The student's own wrong answers on a topic / course, newest first, de-duplicated. */
export function missedQuestionsFor(results: ResultRow[], match: { topic?: string; courseId?: string | null }): Missed[] {
  const out: Missed[] = [];
  const seen = new Set<string>();
  for (const r of results) {
    const hit = (match.courseId && r.courseId === match.courseId) || (match.topic && topicsMatch(r.topic, match.topic));
    if (!hit) continue;
    for (const q of (Array.isArray(r.questions) ? r.questions : []) as Array<Record<string, unknown>>) {
      if (!q || q.isCorrect !== false) continue;
      const c = toCandidate(q, r.topic, "missed", r.id);
      if (!c || seen.has(c.question.toLowerCase())) continue;
      seen.add(c.question.toLowerCase());
      out.push({
        id: `m${out.length + 1}`,
        question: c.question,
        options: c.options,
        correctIndex: c.correctIndex,
        explanation: c.explanation,
        yourAnswer: clean(q.selectedAnswer ?? q.userAnswer) || null,
      });
    }
  }
  return out;
}

/**
 * Questions from the general quiz generator (the fallback path): checked
 * (see validateQuestion) and with their options shuffled, the correct index
 * and any "option B" wording in the explanation moved with them.
 */
export function parseGenerated(content: string, exclude: Set<string>, rng: Rng = Math.random): StudyQuestion[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return [];
  }
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray((parsed as { questions?: unknown[] })?.questions)
      ? (parsed as { questions: unknown[] }).questions
      : [];
  const { questions } = validateQuestions(list, new Set(exclude));
  return shuffleQuestions(questions, rng).map((q, i) => ({ ...q, id: `g${i + 1}` }));
}

export interface PublicPlan {
  sessionId: string;
  title: string;
  topic: string;
  minutes: number;
  goal: StudyGoal;
  passMark: number;
  /** `pass` and `perCorrect` are for the full planned time; less time pays proportionally. */
  xp: { pass: number; perCorrect: number; minimumMinutes: number; dailyCap: number; sessionsPerDay: number };
  /** When the server started this session's clock (ISO). */
  startedAt: string;
  learn: StudyLearn;
  practise: { estimatedMinutes: number; questions: StudyQuestion[] };
  /** No answer key: graded by POST /study/sessions/:id/complete. */
  prove: { estimatedMinutes: number; questions: Array<Pick<StudyQuestion, "id" | "question" | "options">> };
}

export function toPublicPlan(doc: StudySessionDoc): PublicPlan {
  const split = splitMinutes(doc.minutes);
  return {
    sessionId: doc._id,
    title: doc.title,
    topic: doc.topic,
    minutes: doc.minutes,
    goal: doc.goal,
    passMark: PASS_MARK,
    xp: {
      pass: XP_BASE[doc.minutes] ?? 0,
      perCorrect: XP_PER_CORRECT,
      minimumMinutes: minimumMinutes(doc.minutes),
      dailyCap: DAILY_XP_CAP,
      sessionsPerDay: MAX_PAID_SESSIONS_PER_DAY,
    },
    startedAt: new Date(doc.startedAtMs ?? doc.createdAtMs).toISOString(),
    learn: doc.learn,
    practise: { estimatedMinutes: split.practise, questions: doc.practise },
    prove: { estimatedMinutes: split.prove, questions: doc.prove.map(({ id, question, options }) => ({ id, question, options })) },
  };
}

// ─── planning ────────────────────────────────────────────────────────────────

interface Target {
  title: string;
  topic: string;
  examId: string | null;
  courseId: string | null;
  difficulty?: string;
  lesson?: CourseLesson;
  readinessBefore: number | null;
  /** The exam subject or course the topic belongs to. */
  subject?: string;
  /** Several topics taught together (shared exam day, mixed revision). */
  focus?: string[];
  /** Exam syllabus parts this session covers. */
  covers?: string[];
}

async function loadCourse(user: StudyUser, courseId?: string | null) {
  if (!user.email) return null;
  const select = { id: true, title: true, mainTopic: true, difficulty: true, content: true } as const;
  if (courseId) return prisma.course.findFirst({ where: { id: courseId, userEmail: user.email }, select });
  const courses = await prisma.course.findMany({
    where: { userEmail: user.email, completed: false },
    orderBy: { updatedAt: "desc" },
    take: 5,
    select,
  });
  return (courses ?? []).find((c) => lessonsFromContent(c.content).some((l) => !l.done)) ?? null;
}

async function weakestTopic(user: StudyUser, results: ResultRow[], exclude?: string): Promise<string | null> {
  try {
    const weakest = await prisma.conceptMastery.findMany({
      where: { userId: user.id, attempts: { gt: 0 }, mastery: { lt: 0.6 } },
      orderBy: { mastery: "asc" },
      take: 3,
      select: { topic: true },
    });
    const hit = (weakest ?? []).map((w) => clean(w.topic)).find((t) => t && (!exclude || !topicsMatch(t, exclude)));
    if (hit) return hit;
  } catch {
    /* ConceptMastery is optional */
  }
  const weak = weakTopicsFromResults(results).find((t) => !exclude || !topicsMatch(t.topic, exclude));
  return weak?.topic ?? null;
}

async function resolveTarget(user: StudyUser, goal: StudyGoal, results: ResultRow[], now: Date): Promise<Target> {
  if (goal.type === "exam") {
    const exam = goal.examId ? await findExam(user.id, goal.examId) : null;
    if (!exam) throw new StudyError(404, "EXAM_NOT_FOUND", "Exam not found");
    await ensureSyllabus(user, exam, now, 6000).catch(() => {});
    const view = await buildExamView(user, exam, now, { results });
    if (!view.today) throw new StudyError(409, "EXAM_PASSED", "This exam date has passed");
    const base = { examId: exam._id, readinessBefore: view.readiness, subject: exam.subject };
    // Today's session is done and they want another: move on to the next part instead of repeating it.
    const next = view.today.done ? view.plan.slice(1).find((d) => d.kind === "learn") : undefined;
    const day = next ?? view.today;
    if (exam.courseId && day.kind === "learn") {
      const course = await loadCourse(user, exam.courseId);
      const lesson = course ? lessonsFromContent(course.content).find((l) => !l.done) : undefined;
      if (course && lesson) {
        return { ...base, title: lesson.title, topic: lesson.title, courseId: course.id, difficulty: clean(course.difficulty) || undefined, lesson };
      }
    }
    return {
      ...base,
      title: day.title,
      topic: day.topic,
      courseId: exam.courseId,
      focus: day.focus,
      covers: day.kind === "learn" ? (day.focus ?? [day.topic]) : undefined,
    };
  }

  if (goal.type === "course") {
    const course = await loadCourse(user, goal.courseId);
    if (!course) throw new StudyError(404, "COURSE_NOT_FOUND", "No course to continue");
    const lesson = lessonsFromContent(course.content).find((l) => !l.done);
    const courseTitle = clean(course.title) || clean(course.mainTopic);
    const difficulty = clean(course.difficulty) || undefined;
    if (lesson) return { title: lesson.title, topic: lesson.title, examId: null, courseId: course.id, difficulty, lesson, readinessBefore: null, subject: courseTitle };
    return { title: `${courseTitle} review`, topic: clean(course.mainTopic) || courseTitle, examId: null, courseId: course.id, difficulty, readinessBefore: null };
  }

  const given = clean(goal.topic).slice(0, 120);
  const topic = given || (await weakestTopic(user, results)) || clean(results[0]?.topic);
  if (!topic) throw new StudyError(404, "NO_TOPIC", "Take a quiz or start a course first so there is something to study");
  return { title: topic, topic, examId: null, courseId: null, readinessBefore: null };
}

export interface PlanInput {
  minutes: number;
  goal: StudyGoal;
}

/** The lesson as `learn`: sections for clients that render them, and the same text flat in `keyPoints` for those that do not. */
function lessonToLearn(lesson: Lesson, topic: string, estimatedMinutes: number): StudyLearn {
  return {
    kind: "notes",
    estimatedMinutes,
    summary: lesson.intro || `A short lesson on ${topic}.`,
    sections: lesson.sections,
    keyPoints: lesson.sections.flatMap((s) => [...(s.body ? [`${s.title}: ${s.body}`] : []), ...s.keyPoints]),
  };
}

/** The general quiz generator, used only when the lesson-based questions came up short. */
async function fallbackQuestions(target: Target, count: number, material: string, exclude: Set<string>): Promise<StudyQuestion[]> {
  const raw = await openaiService
    .generateQuiz({ topic: target.topic, difficulty: target.difficulty, numberOfQuestions: count, documentContent: material ? material.slice(0, 6000) : undefined })
    .then((r) => r.content)
    .catch((err) => {
      logger.warn("Study", `Question generation failed: ${err instanceof Error ? err.message : String(err)}`);
      return "";
    });
  return parseGenerated(raw, exclude);
}

export async function planStudySession(userId: string, input: PlanInput, now: Date = new Date()): Promise<PublicPlan> {
  if (!STUDY_MINUTES.includes(input.minutes as StudyMinutes)) throw new StudyError(400, "INVALID_MINUTES", "minutes must be 10, 25 or 45");
  const minutes = input.minutes as StudyMinutes;
  const user = await loadStudyUser(userId);
  if (!user) throw new StudyError(404, "NO_USER", "User not found");

  const results = await recentResults(userId, now);
  const target = await resolveTarget(user, input.goal, results, now);
  const date = localDayString(now, user.tz);
  const planKey = [date, minutes, input.goal.type, target.examId ?? target.courseId ?? "", target.topic.toLowerCase()].join("|");

  const open = await findOpenPlan(userId, planKey);
  if (open) {
    // Coming back to a plan left open long ago restarts its clock; a re-render does not.
    const started = open.startedAtMs ?? open.createdAtMs;
    if (now.getTime() - started > RESTART_AFTER_MS) {
      await touchPlanStart(open._id, now.getTime()).catch(() => {});
      return toPublicPlan({ ...open, startedAtMs: now.getTime() });
    }
    return toPublicPlan(open);
  }

  const [practiseCount, proveCount] = QUESTION_COUNTS[minutes];
  const missed = missedQuestionsFor(results, { topic: target.topic, courseId: target.lesson ? null : target.courseId });
  const exclude = new Set(missed.map((m) => m.question.toLowerCase()));
  const theory = target.lesson?.theory ?? "";

  const pack = await buildStudyPack({
    topic: target.topic,
    subject: target.subject,
    minutes,
    difficulty: target.difficulty,
    focus: target.focus,
    missed: missed.slice(0, 4).map((m) => ({ question: m.question, correctAnswer: m.options[m.correctIndex] })),
    lessonText: theory,
    questions: practiseCount + proveCount,
    exclude,
  }).catch((err) => {
    logger.warn("Study", `Study pack failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  });
  if (pack) {
    logger.info("Study", `Pack for "${target.topic}" (${minutes} min) in ${pack.stats.ms}ms`, {
      written: pack.stats.written,
      kept: pack.questions.length,
      rejected: pack.stats.rejected,
      disputed: pack.stats.disputed,
      checked: pack.stats.checked,
    });
  }

  // The exit quiz is filled first, from checked questions; then practice.
  let pool = pack?.questions ?? [];
  if (pool.length < MIN_PROVE) {
    const material = theory || (pack?.lesson?.sections ?? []).flatMap((s) => s.keyPoints).join("\n");
    pool = [...pool, ...(await fallbackQuestions(target, practiseCount + proveCount - pool.length, material, new Set([...exclude, ...pool.map((q) => q.question.toLowerCase())])))];
  }
  // Last resort before failing: questions the answer check disagreed with.
  if (pool.length < MIN_PROVE) pool = [...pool, ...(pack?.disputed ?? [])];
  if (pool.length < MIN_PROVE) throw new StudyError(503, "PLAN_UNAVAILABLE", "Could not build this session right now. Try again in a moment.");

  const strip = ({ question, options, correctIndex, explanation, optionNotes }: StudyQuestion): StudyQuestion => ({
    id: "",
    question,
    options,
    correctIndex,
    explanation,
    ...(optionNotes ? { optionNotes } : {}),
  });
  const prove = pool.slice(0, proveCount).map((q, i) => ({ ...strip(q), id: `x${i + 1}` }));
  // Their own missed questions come last, as extra practice, with the options in a new order.
  const extra = shuffleQuestions(missed.slice(0, EXTRA_MISSED[minutes]).map(strip)).map((q) => ({ ...q, source: "missed" as const }));
  const practise = [...pool.slice(proveCount, proveCount + practiseCount).map((q) => ({ ...strip(q), source: "lesson" as const })), ...extra].map((q, i) => ({
    ...q,
    id: `p${i + 1}`,
  }));

  const split = splitMinutes(minutes);
  let learn: StudyLearn;
  if (target.lesson) {
    const written = pack?.lesson ? lessonToLearn(pack.lesson, target.topic, split.learn) : null;
    learn = {
      kind: "lesson",
      estimatedMinutes: split.learn,
      courseId: target.courseId ?? undefined,
      lessonTitle: target.lesson.title,
      moduleIndex: target.lesson.moduleIndex,
      lessonIndex: target.lesson.lessonIndex,
      lessonNumber: target.lesson.number,
      summary: lessonTeaser(theory, 500) || written?.summary || undefined,
      // The course lesson has no text yet: the lesson written for this session stands in.
      ...(written ? { sections: written.sections, keyPoints: written.keyPoints } : {}),
    };
  } else if (pack?.lesson) {
    learn = lessonToLearn(pack.lesson, target.topic, split.learn);
  } else {
    // No lesson could be written: the worked explanations of the practice questions are the notes.
    const points = practise.map((q) => q.explanation).filter(Boolean).slice(0, 6);
    learn = { kind: "notes", estimatedMinutes: split.learn, summary: `Key ideas in ${target.topic}.`, keyPoints: points };
  }

  const doc: StudySessionDoc = {
    _id: newId(),
    userId,
    planKey,
    date,
    minutes,
    goal: { type: input.goal.type, examId: target.examId ?? undefined, courseId: target.courseId ?? undefined, topic: target.topic },
    title: target.title,
    topic: target.topic,
    examId: target.examId,
    courseId: target.courseId,
    learn,
    practise,
    prove,
    readinessBefore: target.readinessBefore,
    createdAtMs: now.getTime(),
    // The clock starts once the plan is ready, not when it was asked for.
    startedAtMs: Math.abs(Date.now() - now.getTime()) < 120_000 ? Math.max(now.getTime(), Date.now()) : now.getTime(),
    ...(target.covers?.length ? { covers: target.covers } : {}),
    completedAtMs: null,
    gaveUp: false,
    passed: false,
    proveScore: null,
    quizResultId: null,
    summary: null,
  };
  await insertSession(doc);
  return toPublicPlan(doc);
}

// ─── completing ──────────────────────────────────────────────────────────────

export interface CompleteInput {
  learnDone?: boolean;
  /** Share of practice questions answered correctly, 0–1. */
  practiseScore?: number | null;
  /** Chosen option index per exit-quiz question, in order (null = not answered). */
  proveAnswers?: Array<number | null>;
  /** The client's own focus timer, in minutes. It can lower the server's measurement, never raise it. */
  minutesFocused?: number;
  gaveUp?: boolean;
}

async function currentStreak(userId: string): Promise<number> {
  const p = await prisma.userProgress.findUnique({ where: { userId }, select: { currentStreak: true } });
  return Number(p?.currentStreak ?? 0);
}

/**
 * XP once per session, through the shared award function (ledger source
 * `study_session` + sourceId = session id is still the guard). `amount` is the
 * session XP after pass / time-share scaling; streak bonus, the day's first
 * session 2x, double XP and the daily soft cap are applied there.
 */
async function awardXp(userId: string, sessionId: string, amount: number, meta: Record<string, unknown>, answers?: boolean[], now?: Date): Promise<XpAwardResult | null> {
  if (amount <= 0) return null;
  const result = await awardStudySessionXp({ userId, sessionId, baseXp: amount, answers, meta, now });
  return result.awarded ? result : null;
}

async function saveProveResult(user: StudyUser, doc: StudySessionDoc, grade: Grade, focusedSeconds: number, now: Date): Promise<string | null> {
  if (!user.email || grade.answered === 0) return null;
  const questions = doc.prove.map((q, i) => {
    const g = grade.perQuestion[i];
    const chosen = g.yourIndex != null ? q.options[g.yourIndex] : null;
    return {
      id: q.id,
      question: q.question,
      options: q.options,
      correctAnswer: q.options[q.correctIndex],
      selectedAnswer: chosen,
      userAnswer: chosen,
      isCorrect: g.isCorrect,
      explanation: q.explanation,
      topic: doc.topic,
      isAiGenerated: true,
    };
  });
  const failed = questions.filter((q) => !q.isCorrect);
  const row = await prisma.quizResult.create({
    data: {
      userId: user.id,
      userEmail: user.email,
      topic: doc.topic,
      subtopics: [],
      questions,
      quizType: "study_session",
      score: grade.correct,
      totalQuestions: grade.total,
      accuracy: Math.round((grade.correct / Math.max(1, grade.total)) * 10000) / 100,
      timeSpent: Math.max(0, Math.round(focusedSeconds)),
      completed: true,
      failedQuestionIds: failed.map((q) => q.id),
      failedConcepts: failed.map((q) => ({ id: q.id, question: q.question, correctAnswer: q.correctAnswer, userAnswer: q.userAnswer, explanation: q.explanation || "" })),
      courseId: doc.courseId ?? undefined,
      createdAt: now,
    } as any,
    select: { id: true },
  });
  return row?.id ?? null;
}

async function nextSessionFor(user: StudyUser, doc: StudySessionDoc, now: Date): Promise<{ next: StudySummary["nextSession"]; readiness?: StudySummary["readiness"] }> {
  if (doc.examId) {
    const exam = await findExam(user.id, doc.examId);
    if (!exam) return { next: null };
    const view = await buildExamView(user, exam, now);
    const upcoming = view.today?.done ? view.plan[1] : view.plan[0];
    return {
      next: upcoming
        ? { title: upcoming.title, minutes: upcoming.minutes, when: view.today?.done ? "tomorrow" : "today", goal: { type: "exam", examId: exam._id } }
        : null,
      readiness: {
        subject: view.subject,
        before: doc.readinessBefore ?? view.readiness,
        after: view.readiness,
        daysLeft: view.daysLeft,
        status: view.readinessStatus,
      },
    };
  }
  if (doc.courseId) {
    const course = await loadCourse(user, doc.courseId);
    const lesson = course ? lessonsFromContent(course.content).find((l) => !l.done) : undefined;
    if (lesson) return { next: { title: lesson.title, minutes: doc.minutes, when: "next", goal: { type: "course", courseId: doc.courseId } } };
  }
  const results = await recentResults(user.id, now);
  const topic = await weakestTopic(user, results, doc.passed ? doc.topic : undefined);
  return { next: topic ? { title: topic, minutes: doc.minutes, when: "next", goal: { type: "topic", topic } } : null };
}

export async function completeStudySession(userId: string, sessionId: string, input: CompleteInput, now: Date = new Date()): Promise<StudySummary> {
  const doc = await findSession(userId, sessionId);
  if (!doc) throw new StudyError(404, "NOT_FOUND", "Session not found");
  if (doc.completedAtMs != null && doc.summary) return doc.summary;

  const gaveUp = Boolean(input.gaveUp);
  const grade = gradeProve(doc.prove, input.proveAnswers);
  const passed = !gaveUp && grade.passed;
  const user = (await loadStudyUser(userId)) ?? { id: userId, email: null, tz: "UTC" };
  const today = localDayString(now, user.tz);

  const claimed = await claimSessionCompletion(userId, sessionId, {
    completedAtMs: now.getTime(),
    completedDate: today,
    gaveUp,
    passed,
    proveScore: grade.score,
  });
  if (!claimed) {
    const latest = await findSession(userId, sessionId);
    if (latest?.summary) return latest.summary;
  }

  // Read after the claim so two sessions finished together cannot both be credited the same minutes.
  const others = (await findRecentFinished(userId, 40).catch(() => [] as StudySessionDoc[])).filter((s) => s._id !== sessionId);
  const previousEndMs = Math.max(0, ...others.map((s) => Number(s.completedAtMs ?? 0)).filter((ms) => ms <= now.getTime()));
  const timing = measureSession({
    minutes: doc.minutes,
    startedAtMs: doc.startedAtMs ?? doc.createdAtMs,
    nowMs: now.getTime(),
    previousEndMs,
    clientMinutes: input.minutesFocused,
    gaveUp,
  });
  const potentialXp = computeSessionXp(doc.minutes, passed, grade.correct, gaveUp);
  const cap = applyDailyXpCap(
    computeSessionXp(doc.minutes, passed, grade.correct, gaveUp, timing.timeShare),
    others.filter((s) => (s.completedDate ?? s.date) === today).map((s) => Number(s.xp ?? s.summary?.xp ?? 0))
  );
  const session: StudySessionDoc = {
    ...doc,
    completedAtMs: now.getTime(),
    completedDate: today,
    gaveUp,
    passed,
    proveScore: grade.score,
    focusedSeconds: timing.focusedSeconds,
    fullCompletion: timing.fullCompletion,
  };

  let xp = 0;
  let award: XpAwardResult | null = null;
  let quizResultId: string | null = null;
  let streakCounted = false;
  if (claimed) {
    await updateSession(sessionId, { focusedSeconds: timing.focusedSeconds, fullCompletion: timing.fullCompletion }).catch(() => {});
  }
  if (claimed && !gaveUp) {
    try {
      const existing = await prisma.userProgress.findUnique({ where: { userId }, select: { id: true } });
      if (!existing && user.email) await prisma.userProgress.create({ data: newUserProgressCreate(userId, user.email, user.tz) as never });
      if (timing.counted) {
        await applyStreakAdvanceOnActivity(userId, now);
        streakCounted = true;
        // Same unit as the rest of the app: seconds.
        await prisma.userProgress.update({ where: { userId }, data: { totalStudyTime: { increment: BigInt(timing.focusedSeconds) } } });
      }
      quizResultId = await saveProveResult(user, session, grade, timing.focusedSeconds, now);
      if (quizResultId) await updateSession(sessionId, { quizResultId });
      award = await awardXp(userId, sessionId, cap.xp, {
        taskType: "study_session",
        minutes: doc.minutes,
        focusedSeconds: timing.focusedSeconds,
        passed,
        proveScore: grade.score,
        goal: doc.goal.type,
      }, grade.perQuestion.map((g) => g.isCorrect === true), now);
      xp = award?.xp ?? 0;
      if (xp > 0) await updateSession(sessionId, { xp });
      if (passed && timing.fullCompletion && input.learnDone && doc.learn.kind === "lesson" && doc.courseId && doc.learn.lessonTitle && user.email) {
        await syncSubtopicCompletion({ courseId: doc.courseId, userEmail: user.email, userId, subtopicTitle: doc.learn.lessonTitle, topics: doc.learn.summary ?? "" });
      }
    } catch (err) {
      logger.warn("Study", `Session crediting failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    // Today's tasks. The streak may have been advanced here rather than by the
    // daily login, which is the only other place "Keep Your Streak" is ticked.
    try {
      if (streakCounted && (await currentStreak(userId)) >= 1) await applyDailyTask(userId, "maintain_streak");
      if (timing.fullCompletion && input.learnDone) await applyDailyTask(userId, "complete_lesson");
    } catch (err) {
      logger.warn("Study", `Daily tasks not updated: ${err instanceof Error ? err.message : String(err)}`);
    }
    void recordEvent({
      userId,
      eventType: ActivityEventType.LEARNING_SESSION_COMPLETED,
      entityId: sessionId,
      entityType: "study_session",
      metadata: { passed, proveScore: grade.score, minutes: doc.minutes, focusedSeconds: timing.focusedSeconds, fullCompletion: timing.fullCompletion, goal: doc.goal.type },
      occurredAt: now,
    });
  }

  const learnt: string[] = [];
  if (input.learnDone) {
    if (doc.learn.kind === "lesson") learnt.push(`Lesson ${doc.learn.lessonNumber ?? ""}: ${doc.learn.lessonTitle}`.replace("Lesson :", "Lesson:"));
    else if (doc.learn.kind === "review") learnt.push(`Went back over ${doc.learn.cards?.length ?? 0} questions you missed in ${doc.topic}`);
    else if (doc.learn.sections?.length) learnt.push(`${doc.topic}: ${doc.learn.sections.map((sec) => sec.title).join(", ")}`);
    else learnt.push(`Key ideas in ${doc.topic}`);
  }
  const practise = Number(input.practiseScore);
  if (doc.practise.length > 0 && Number.isFinite(practise) && input.practiseScore != null) {
    const share = Math.min(1, Math.max(0, practise > 1 ? practise / 100 : practise));
    learnt.push(`Practised ${doc.practise.length} questions, ${Math.round(share * doc.practise.length)} right`);
  }
  if (grade.answered > 0) learnt.push(`Exit quiz: ${grade.correct} of ${grade.total} right`);

  let next: Awaited<ReturnType<typeof nextSessionFor>> = { next: null };
  try {
    next = await nextSessionFor(user, { ...session, quizResultId }, now);
  } catch (err) {
    logger.warn("Study", `Next-session lookup failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  const summary: StudySummary = {
    sessionId,
    title: doc.title,
    learnt,
    proveScore: grade.score,
    proveCorrect: grade.correct,
    proveTotal: grade.total,
    passed,
    gaveUp,
    xp,
    streakDays: await currentStreak(userId).catch(() => 0),
    minutesFocused: Math.round(timing.focusedSeconds / 60),
    fullCompletion: timing.fullCompletion,
    timing: {
      plannedMinutes: doc.minutes,
      minimumMinutes: minimumMinutes(doc.minutes),
      elapsedSeconds: timing.elapsedSeconds,
      focusedSeconds: timing.focusedSeconds,
    },
    ...(award ? { award } : {}),
    xpDetail: { potential: potentialXp, timeShare: Math.round(timing.timeShare * 100) / 100, dailyCapReached: cap.capReached, dailyXpLeft: cap.left },
    streakCounted,
    reviewScheduled: Boolean(quizResultId) && grade.correct < grade.total,
    review: grade.answered > 0
      ? doc.prove.map((q, i) => {
          const yourIndex = grade.perQuestion[i].yourIndex;
          const why = yourIndex != null && yourIndex !== q.correctIndex ? clean(q.optionNotes?.[yourIndex]) || null : null;
          return {
            question: q.question,
            options: q.options,
            correctIndex: q.correctIndex,
            yourIndex,
            // For clients that only show `explanation`, it also says why their choice is wrong.
            explanation: why ? `${q.explanation} Why "${q.options[yourIndex as number]}" is wrong: ${why}`.trim() : q.explanation,
            correctExplanation: q.explanation,
            whyYoursIsWrong: why,
            ...(q.optionNotes ? { optionNotes: q.optionNotes } : {}),
          };
        })
      : [],
    ...(next.readiness ? { readiness: next.readiness } : {}),
    nextSession: next.next,
  };
  if (claimed) await updateSession(sessionId, { summary }).catch(() => {});
  return summary;
}
