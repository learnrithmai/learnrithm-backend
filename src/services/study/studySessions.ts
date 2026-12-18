/**
 * Guided study sessions: Goal → Learn → Practise → Prove → Next.
 *
 * `planStudySession` builds a session from the student's real data:
 *   - exam   → today's planned session for that exam (see studyExams.ts)
 *   - course → the next unfinished lesson of the course
 *   - topic  → the given topic, or their weakest one (lowest ConceptMastery,
 *              otherwise the topic with the most missed quiz questions)
 * Learn is the lesson itself, a review of the questions they got wrong, or
 * short key points. Practise reuses their own missed questions first and
 * tops up with generated ones; Prove is always freshly generated and its
 * answer key never leaves the server. An unfinished plan for the same goal,
 * length and day is returned as-is (no second generation).
 *
 * `completeStudySession` grades the exit quiz and, unless the student gave
 * up: saves it as a QuizResult (which feeds spaced-review pushes, question of
 * the day and today's minutes), advances the streak, marks the lesson done
 * when the quiz was passed, and awards XP once:
 *     xp = base(10 min → 10, 25 → 30, 45 → 60) × (passed ? 1 : 0.5)
 *          + 5 per correct exit-quiz answer
 * Giving up forfeits the XP and does not count for the streak.
 */
import prisma from "@/config/db/prisma";
import logger from "@/utils/chalkLogger";
import openaiService from "@/services/openai/openaiService";
import { applyStreakAdvanceOnActivity } from "@/services/streakService";
import { recordEvent } from "@/services/activityService";
import { ActivityEventType } from "@/notifications/constants";
import { localDayString } from "@/utils/streakEngine";
import { applyXp } from "@/utils/xpLeveling";
import { newUserProgressCreate } from "@/utils/userProgressDefaults";
import { toCandidate } from "@/services/quiz/questionOfTheDay";
import { lessonTeaser } from "@/services/course/courseAccess";
import { syncSubtopicCompletion } from "@/services/course/progressSync";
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
  findSession,
  insertSession,
  newId,
  updateSession,
} from "./studyStore";
import {
  CourseLesson,
  ResultRow,
  StudyError,
  StudyUser,
  buildExamView,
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

function clean(s: unknown): string {
  return String(s ?? "").replace(/\s+/g, " ").trim();
}

// ─── pure helpers ────────────────────────────────────────────────────────────

/** XP for a finished session (see the module doc). */
export function computeSessionXp(minutes: number, passed: boolean, correct: number, gaveUp = false): number {
  if (gaveUp) return 0;
  const base = XP_BASE[minutes as StudyMinutes] ?? 0;
  return Math.round(base * (passed ? 1 : 0.5)) + XP_PER_CORRECT * Math.max(0, Math.floor(correct));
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

export function parseGenerated(content: string, exclude: Set<string>): StudyQuestion[] {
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
  const out: StudyQuestion[] = [];
  const seen = new Set(exclude);
  for (const q of list as Array<Record<string, unknown>>) {
    const c = toCandidate(q, "", "generated", null);
    if (!c || seen.has(c.question.toLowerCase())) continue;
    seen.add(c.question.toLowerCase());
    out.push({ id: `g${out.length + 1}`, question: c.question, options: c.options, correctIndex: c.correctIndex, explanation: c.explanation });
  }
  return out;
}

export interface PublicPlan {
  sessionId: string;
  title: string;
  topic: string;
  minutes: number;
  goal: StudyGoal;
  passMark: number;
  xp: { pass: number; perCorrect: number };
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
    xp: { pass: XP_BASE[doc.minutes] ?? 0, perCorrect: XP_PER_CORRECT },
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
    const view = await buildExamView(user, exam, now, { results });
    if (!view.today) throw new StudyError(409, "EXAM_PASSED", "This exam date has passed");
    const base = { examId: exam._id, readinessBefore: view.readiness };
    if (exam.courseId && view.today.kind === "learn") {
      const course = await loadCourse(user, exam.courseId);
      const lesson = course ? lessonsFromContent(course.content).find((l) => !l.done) : undefined;
      if (course && lesson) {
        return { ...base, title: lesson.title, topic: lesson.title, courseId: course.id, difficulty: clean(course.difficulty) || undefined, lesson };
      }
    }
    return { ...base, title: view.today.title, topic: view.today.topic, courseId: exam.courseId };
  }

  if (goal.type === "course") {
    const course = await loadCourse(user, goal.courseId);
    if (!course) throw new StudyError(404, "COURSE_NOT_FOUND", "No course to continue");
    const lesson = lessonsFromContent(course.content).find((l) => !l.done);
    const courseTitle = clean(course.title) || clean(course.mainTopic);
    const difficulty = clean(course.difficulty) || undefined;
    if (lesson) return { title: lesson.title, topic: lesson.title, examId: null, courseId: course.id, difficulty, lesson, readinessBefore: null };
    return { title: `${courseTitle} review`, topic: clean(course.mainTopic) || courseTitle, examId: null, courseId: course.id, difficulty, readinessBefore: null };
  }

  const given = clean(goal.topic).slice(0, 120);
  const topic = given || (await weakestTopic(user, results)) || clean(results[0]?.topic);
  if (!topic) throw new StudyError(404, "NO_TOPIC", "Take a quiz or start a course first so there is something to study");
  return { title: topic, topic, examId: null, courseId: null, readinessBefore: null };
}

async function generateKeyPoints(topic: string): Promise<string[]> {
  try {
    const res = await openaiService.chatCompletion(
      [
        { role: "system", content: 'You are a concise tutor. Return JSON only: {"keyPoints": ["..."]}.' },
        { role: "user", content: `Give 5 key points a student must know about "${topic}". One or two short sentences each, plain text.` },
      ],
      { responseFormat: "json", maxTokens: 900, timeoutMs: 30000, retries: 0 }
    );
    const parsed = JSON.parse(res.content) as { keyPoints?: unknown };
    return (Array.isArray(parsed?.keyPoints) ? parsed.keyPoints : []).map(clean).filter(Boolean).slice(0, 6);
  } catch {
    return [];
  }
}

export interface PlanInput {
  minutes: number;
  goal: StudyGoal;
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
  if (open) return toPublicPlan(open);

  const [practiseCount, proveCount] = QUESTION_COUNTS[minutes];
  const missed = missedQuestionsFor(results, { topic: target.topic, courseId: target.lesson ? null : target.courseId });
  const practiseFromMissed = missed.slice(0, practiseCount);
  const needed = proveCount + (practiseCount - practiseFromMissed.length);
  const wantsNotes = !target.lesson && missed.length === 0;

  const [generatedRaw, keyPoints] = await Promise.all([
    openaiService
      .generateQuiz({
        topic: target.topic,
        difficulty: target.difficulty,
        numberOfQuestions: needed,
        documentContent: target.lesson?.theory ? target.lesson.theory.slice(0, 6000) : undefined,
      })
      .then((r) => r.content)
      .catch((err) => {
        logger.warn("Study", `Question generation failed: ${err instanceof Error ? err.message : String(err)}`);
        return "";
      }),
    wantsNotes ? generateKeyPoints(target.topic) : Promise.resolve([] as string[]),
  ]);
  const generated = parseGenerated(generatedRaw, new Set(missed.map((m) => m.question.toLowerCase())));

  const strip = ({ id, question, options, correctIndex, explanation }: StudyQuestion): StudyQuestion => ({ id, question, options, correctIndex, explanation });
  let prove = generated.slice(0, proveCount);
  let practise = [...practiseFromMissed.map(strip), ...generated.slice(proveCount)].slice(0, practiseCount);
  // The generator came up short: the exit quiz comes first, from their own missed questions.
  if (prove.length < MIN_PROVE) {
    const spare = missed.slice(practiseCount).map(strip);
    prove = [...prove, ...spare].slice(0, proveCount);
    while (prove.length < MIN_PROVE && practise.length > 0) prove.push(practise.pop() as StudyQuestion);
  }
  if (prove.length < MIN_PROVE) throw new StudyError(503, "PLAN_UNAVAILABLE", "Could not build this session right now. Try again in a moment.");
  practise = practise.map((q, i) => ({ ...q, id: `p${i + 1}` }));
  prove = prove.map((q, i) => ({ ...q, id: `x${i + 1}` }));

  const split = splitMinutes(minutes);
  let learn: StudyLearn;
  if (target.lesson) {
    learn = {
      kind: "lesson",
      estimatedMinutes: split.learn,
      courseId: target.courseId ?? undefined,
      lessonTitle: target.lesson.title,
      moduleIndex: target.lesson.moduleIndex,
      lessonIndex: target.lesson.lessonIndex,
      lessonNumber: target.lesson.number,
      summary: lessonTeaser(target.lesson.theory, 500) || undefined,
    };
  } else if (missed.length > 0) {
    learn = {
      kind: "review",
      estimatedMinutes: split.learn,
      summary: `The ${missed.length === 1 ? "question" : `${Math.min(5, missed.length)} questions`} you missed in ${target.topic}, with the right answers.`,
      cards: missed.slice(0, 5).map((m) => ({
        question: m.question,
        yourAnswer: m.yourAnswer,
        correctAnswer: m.options[m.correctIndex],
        explanation: m.explanation,
      })),
    };
  } else {
    // No stored material: the worked explanations of the practice questions are the notes.
    const points = keyPoints.length ? keyPoints : practise.map((q) => q.explanation).filter(Boolean).slice(0, 5);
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
  minutesFocused?: number;
  gaveUp?: boolean;
}

async function currentStreak(userId: string): Promise<number> {
  const p = await prisma.userProgress.findUnique({ where: { userId }, select: { currentStreak: true } });
  return Number(p?.currentStreak ?? 0);
}

/** XP once per session (XpEvent source `study_session` + sourceId is the guard). */
async function awardXp(userId: string, sessionId: string, amount: number, meta: Record<string, unknown>): Promise<number> {
  if (amount <= 0) return 0;
  const prior = await prisma.xpEvent.findFirst({ where: { userId, source: "study_session", sourceId: sessionId }, select: { id: true } });
  if (prior) return 0;
  const progress = await prisma.userProgress.findUnique({ where: { userId }, select: { currentXp: true } });
  if (!progress) return 0;
  const applied = applyXp(Number(progress.currentXp), amount);
  await prisma.$transaction([
    prisma.userProgress.update({
      where: { userId },
      data: {
        currentXp: BigInt(applied.newTotalXp),
        currentLevel: BigInt(applied.newLevel),
        nextLevelThreshold: BigInt(applied.nextLevelThreshold),
        coins: { increment: BigInt(applied.coinsFromLevelUp) },
      },
    }),
    prisma.xpEvent.create({
      data: {
        userId,
        source: "study_session",
        sourceId: sessionId,
        amount: BigInt(amount),
        balanceAfter: BigInt(applied.newTotalXp),
        metadata: { ...meta, leveledUp: applied.leveledUp } as any,
      },
    }),
  ]);
  return amount;
}

async function saveProveResult(user: StudyUser, doc: StudySessionDoc, grade: Grade, minutesFocused: number, now: Date): Promise<string | null> {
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
      timeSpent: Math.max(0, Math.round(minutesFocused * 60)),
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
      readiness: { subject: view.subject, before: doc.readinessBefore ?? view.readiness, after: view.readiness, daysLeft: view.daysLeft },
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
  const minutesFocused = Math.min(doc.minutes, Math.max(0, Math.round(Number(input.minutesFocused) || 0)));

  const claimed = await claimSessionCompletion(userId, sessionId, { completedAtMs: now.getTime(), gaveUp, passed, proveScore: grade.score });
  if (!claimed) {
    const latest = await findSession(userId, sessionId);
    if (latest?.summary) return latest.summary;
  }
  const session: StudySessionDoc = { ...doc, completedAtMs: now.getTime(), gaveUp, passed, proveScore: grade.score };

  const user = (await loadStudyUser(userId)) ?? { id: userId, email: null, tz: "UTC" };
  let xp = 0;
  let quizResultId: string | null = null;
  if (claimed && !gaveUp) {
    try {
      const existing = await prisma.userProgress.findUnique({ where: { userId }, select: { id: true } });
      if (!existing && user.email) await prisma.userProgress.create({ data: newUserProgressCreate(userId, user.email, user.tz) as never });
      await applyStreakAdvanceOnActivity(userId, now);
      quizResultId = await saveProveResult(user, session, grade, minutesFocused, now);
      if (quizResultId) await updateSession(sessionId, { quizResultId });
      xp = await awardXp(userId, sessionId, computeSessionXp(doc.minutes, passed, grade.correct), {
        taskType: "study_session",
        minutes: doc.minutes,
        passed,
        proveScore: grade.score,
        goal: doc.goal.type,
      });
      if (passed && input.learnDone && doc.learn.kind === "lesson" && doc.courseId && doc.learn.lessonTitle && user.email) {
        await syncSubtopicCompletion({ courseId: doc.courseId, userEmail: user.email, userId, subtopicTitle: doc.learn.lessonTitle, topics: doc.learn.summary ?? "" });
      }
    } catch (err) {
      logger.warn("Study", `Session crediting failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    void recordEvent({
      userId,
      eventType: ActivityEventType.LEARNING_SESSION_COMPLETED,
      entityId: sessionId,
      entityType: "study_session",
      metadata: { passed, proveScore: grade.score, minutes: doc.minutes, goal: doc.goal.type },
      occurredAt: now,
    });
  }

  const learnt: string[] = [];
  if (input.learnDone) {
    if (doc.learn.kind === "lesson") learnt.push(`Lesson ${doc.learn.lessonNumber ?? ""}: ${doc.learn.lessonTitle}`.replace("Lesson :", "Lesson:"));
    else if (doc.learn.kind === "review") learnt.push(`Went back over ${doc.learn.cards?.length ?? 0} questions you missed in ${doc.topic}`);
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
    minutesFocused,
    reviewScheduled: Boolean(quizResultId) && grade.correct < grade.total,
    review: grade.answered > 0
      ? doc.prove.map((q, i) => ({
          question: q.question,
          options: q.options,
          correctIndex: q.correctIndex,
          yourIndex: grade.perQuestion[i].yourIndex,
          explanation: q.explanation,
        }))
      : [],
    ...(next.readiness ? { readiness: next.readiness } : {}),
    nextSession: next.next,
  };
  if (claimed) await updateSession(sessionId, { summary }).catch(() => {});
  return summary;
}
