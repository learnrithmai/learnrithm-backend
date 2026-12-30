/**
 * Final course assessment — the graded gate in front of a certificate.
 *
 * The questions are written by the AI from the course's own lessons, and the
 * answer key never leaves the server:
 *
 *   start  → the questions go to the learner WITHOUT answers, plus a sealed
 *            attempt token (AES-256-GCM) that holds the questions, the key,
 *            the course, the learner and an expiry.
 *   submit → the token is opened, the answers are graded here, and the attempt
 *            is stored as a QuizResult tagged COURSE_ASSESSMENT_TYPE.
 *
 * A token can be graded once (its id is stored with the attempt), and a
 * learner gets a limited number of attempts per day, so the key cannot be
 * found by trial and error.
 */
import crypto from "crypto";
import prisma from "@/config/db/prisma";
import openaiService from "@/services/openai/openaiService";
import { ENV } from "@/validations/envSchema";
import logger from "@/utils/chalkLogger";
import { parseContentSections } from "@/services/course/progressSync";
import {
  ASSESSMENT_PASS_MARK,
  COURSE_ASSESSMENT_TYPE,
  certificateCourseName,
  courseLessons,
  getCertificateEligibility,
  type CertificateCourse,
  type CertificateLearner,
} from "./certificateService";

export const ASSESSMENT_QUESTION_COUNT = 10;
export const ASSESSMENT_MINUTES = 45;
export const ASSESSMENT_ATTEMPTS_PER_DAY = 3;
const DAY_MS = 24 * 60 * 60 * 1000;

export type AssessmentErrorCode =
  | "LESSONS_INCOMPLETE"
  | "ATTEMPT_LIMIT"
  | "GENERATION_FAILED"
  | "INVALID_ATTEMPT"
  | "ATTEMPT_EXPIRED"
  | "ATTEMPT_ALREADY_GRADED"
  | "INVALID_ANSWERS";

export class AssessmentError extends Error {
  constructor(
    public code: AssessmentErrorCode,
    message: string,
    public status: number,
    public details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "AssessmentError";
  }
}

interface SealedQuestion {
  question: string;
  options: string[];
  /** Index into options. */
  answer: number;
  explanation: string;
}

interface SealedAttempt {
  v: 1;
  jti: string;
  courseId: string;
  userId: string;
  exp: number;
  questions: SealedQuestion[];
}

function key(): Buffer {
  return Buffer.from(crypto.hkdfSync("sha256", ENV.JWT_SECRET, "learnrithm-certificate", "assessment-attempt", 32));
}

function seal(attempt: SealedAttempt): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key(), iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(attempt), "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), body].map((part) => part.toString("base64url")).join(".");
}

function unseal(token: string): SealedAttempt | null {
  try {
    const [iv, tag, body] = token.split(".");
    if (!iv || !tag || !body) return null;
    const decipher = crypto.createDecipheriv("aes-256-gcm", key(), Buffer.from(iv, "base64url"));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    const text = Buffer.concat([decipher.update(Buffer.from(body, "base64url")), decipher.final()]).toString("utf8");
    const parsed = JSON.parse(text) as SealedAttempt;
    return parsed && parsed.v === 1 && Array.isArray(parsed.questions) ? parsed : null;
  } catch {
    return null;
  }
}

const attemptTag = (jti: string) => `assessment:${jti}`;
/** Tokens being graded right now (single backend instance): blocks a double submit. */
const grading = new Set<string>();

/** Attempts in the last 24 hours, and when the next one opens if at the limit. */
export async function attemptWindow(courseId: string, userId: string) {
  const since = new Date(Date.now() - DAY_MS);
  const recent = await prisma.quizResult.findMany({
    where: { userId, courseId, quizType: COURSE_ASSESSMENT_TYPE, completed: true, createdAt: { gte: since } },
    select: { createdAt: true },
    orderBy: { createdAt: "asc" },
  });
  const attemptsLeft = Math.max(0, ASSESSMENT_ATTEMPTS_PER_DAY - recent.length);
  const nextAttemptAt =
    attemptsLeft === 0 && recent.length ? new Date(recent[0].createdAt.getTime() + DAY_MS) : null;
  return { attemptsUsed: recent.length, attemptsLeft, nextAttemptAt };
}

/** Keep only well-formed four-option questions whose answer is one of the options. */
export function cleanGeneratedQuestions(raw: unknown): SealedQuestion[] {
  const list = Array.isArray(raw) ? raw : [];
  const seen = new Set<string>();
  const out: SealedQuestion[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const q = item as Record<string, unknown>;
    const question = typeof q.question === "string" ? q.question.replace(/\s+/g, " ").trim() : "";
    const options = Array.isArray(q.options)
      ? q.options.map((o) => (typeof o === "string" ? o.replace(/\s+/g, " ").trim() : "")).filter(Boolean)
      : [];
    if (question.length < 8 || options.length !== 4) continue;
    if (new Set(options.map((o) => o.toLowerCase())).size !== 4) continue;

    // The model answers with the option text, or with a letter (A–D).
    const given = typeof q.correctAnswer === "string" ? q.correctAnswer.trim() : "";
    let answer = options.findIndex((o) => o.toLowerCase() === given.toLowerCase());
    if (answer === -1 && /^[A-Da-d][).:]?$/.test(given)) answer = given.toUpperCase().charCodeAt(0) - 65;
    if (answer < 0 || answer > 3) continue;

    const fingerprint = question.toLowerCase();
    if (seen.has(fingerprint)) continue;
    seen.add(fingerprint);
    out.push({
      question: question.slice(0, 600),
      options: options.map((o) => o.slice(0, 300)),
      answer,
      explanation: typeof q.explanation === "string" ? q.explanation.trim().slice(0, 600) : "",
    });
  }
  return out;
}

const STOP_WORDS = new Set("a an and are as at be by do does for from in is it its of on or that the this to what when where which why with most mainly primarily primary typically usually".split(" "));
const contentWords = (text: string) =>
  new Set(text.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(" ").filter((w) => w.length > 2 && !STOP_WORDS.has(w)).map((w) => w.replace(/(ing|es|s)$/, "")));

/** How alike two questions are, 0–1, judged on the question plus its right answer. */
function likeness(a: SealedQuestion, b: SealedQuestion): number {
  const wa = contentWords(`${a.question} ${a.options[a.answer]}`);
  const wb = contentWords(`${b.question} ${b.options[b.answer]}`);
  if (!wa.size || !wb.size) return 0;
  let shared = 0;
  for (const w of wa) if (wb.has(w)) shared++;
  return shared / Math.min(wa.size, wb.size);
}

/** Drop questions that ask the same thing as an earlier one in different words. */
export function dropNearDuplicates(questions: SealedQuestion[], threshold = 0.55): SealedQuestion[] {
  const kept: SealedQuestion[] = [];
  for (const q of questions) if (!kept.some((k) => likeness(k, q) >= threshold)) kept.push(q);
  return kept;
}

/** Shuffle options so the right answer's position carries no pattern. */
function shuffled(question: SealedQuestion): SealedQuestion {
  const order = question.options.map((_, i) => i);
  for (let i = order.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [order[i], order[j]] = [order[j], order[i]];
  }
  return {
    ...question,
    options: order.map((i) => question.options[i]),
    answer: order.indexOf(question.answer),
  };
}

/**
 * Courses whose lessons carry stored quizzes (lesson quizzes, see
 * services/course/lessonQuizService) get their final paper drawn from those:
 * a random spread across every lesson, no AI call, works on any model.
 */
export function questionsFromLessonQuizzes(content: string | null | undefined): SealedQuestion[] {
  const groups: SealedQuestion[][] = [];
  for (const section of parseContentSections(content) as any[]) {
    for (const lesson of section?.subtopics || []) {
      const qs = Array.isArray(lesson?.lessonQuiz) ? cleanStored(lesson.lessonQuiz) : [];
      if (qs.length) groups.push([...qs].sort(() => crypto.randomInt(3) - 1));
    }
  }
  if (groups.reduce((n, g) => n + g.length, 0) < ASSESSMENT_QUESTION_COUNT) return [];
  // Visit lessons in random order, one question each, until the paper is full.
  const order = groups.map((_, i) => i).sort(() => crypto.randomInt(3) - 1);
  const picked: SealedQuestion[] = [];
  for (let round = 0; picked.length < ASSESSMENT_QUESTION_COUNT; round++) {
    let added = false;
    for (const i of order) {
      if (picked.length >= ASSESSMENT_QUESTION_COUNT) break;
      const q = groups[i][round];
      if (q) { picked.push(q); added = true; }
    }
    if (!added) break;
  }
  return picked;
}

function cleanStored(raw: unknown[]): SealedQuestion[] {
  return raw.flatMap((q: any) =>
    q && typeof q.question === "string" && Array.isArray(q.options) && q.options.length === 4 && Number.isInteger(q.answer) && q.answer >= 0 && q.answer < 4
      ? [{ question: q.question, options: q.options.map(String), answer: q.answer, explanation: typeof q.explanation === "string" ? q.explanation : "" }]
      : [],
  );
}

async function writeQuestions(course: CertificateCourse): Promise<SealedQuestion[]> {
  const fromLessons = questionsFromLessonQuizzes(course.content);
  if (fromLessons.length >= ASSESSMENT_QUESTION_COUNT) return fromLessons;

  const lessons = courseLessons(course);
  const name = certificateCourseName(course);
  const topic = lessons.length
    ? `${name}. The questions must cover these lessons evenly: ${lessons.slice(0, 20).join("; ")}`
    : name;

  let collected: SealedQuestion[] = [];
  // Ask for spare so malformed and repeated ones can be dropped; one retry.
  for (let attempt = 0; attempt < 2 && collected.length < ASSESSMENT_QUESTION_COUNT; attempt++) {
    try {
      const result = await openaiService.generateQuiz({ feature: "certificate_assessment",
        topic,
        numberOfQuestions: ASSESSMENT_QUESTION_COUNT + 4,
        difficulty: "medium",
        educationLevel: "intermediate",
        language: "english",
        subtopics: lessons.slice(0, 20),
      });
      const parsed = JSON.parse(result.content) as { questions?: unknown };
      const merged = [...collected, ...cleanGeneratedQuestions(parsed.questions)];
      const unique = new Map(merged.map((q) => [q.question.toLowerCase(), q]));
      collected = dropNearDuplicates(Array.from(unique.values()));
    } catch (error) {
      logger.warn(`[Assessment] question generation failed (try ${attempt + 1}): ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return collected.slice(0, ASSESSMENT_QUESTION_COUNT);
}

export async function startAssessment(course: CertificateCourse, learner: CertificateLearner) {
  const eligibility = await getCertificateEligibility(course, learner);
  if (!eligibility.lessonsDone) {
    throw new AssessmentError("LESSONS_INCOMPLETE", "Finish every lesson before taking the final assessment.", 409, {
      lessonsCompleted: eligibility.lessonsCompleted,
      lessonsTotal: eligibility.lessonsTotal,
    });
  }

  const window = await attemptWindow(course.id, learner.id);
  if (window.attemptsLeft === 0) {
    throw new AssessmentError("ATTEMPT_LIMIT", "You have used today's attempts. Review the lessons and try again later.", 429, {
      nextAttemptAt: window.nextAttemptAt,
    });
  }

  const questions = (await writeQuestions(course)).map(shuffled);
  // Never grade a learner on a short paper: it would make passing easier or
  // a single slip decisive.
  if (questions.length < ASSESSMENT_QUESTION_COUNT) {
    throw new AssessmentError("GENERATION_FAILED", "We couldn't prepare your assessment. Please try again in a moment.", 503);
  }

  const expiresAt = new Date(Date.now() + ASSESSMENT_MINUTES * 60 * 1000);
  const attemptToken = seal({
    v: 1,
    jti: crypto.randomUUID(),
    courseId: course.id,
    userId: learner.id,
    exp: expiresAt.getTime(),
    questions,
  });

  return {
    attemptToken,
    expiresAt,
    passMark: ASSESSMENT_PASS_MARK,
    attemptsLeftAfterThis: window.attemptsLeft - 1,
    questions: questions.map((q, index) => ({ id: index, question: q.question, options: q.options })),
  };
}

export async function submitAssessment(
  course: CertificateCourse,
  learner: CertificateLearner,
  attemptToken: string,
  answers: unknown,
) {
  const attempt = unseal(attemptToken);
  if (!attempt || attempt.courseId !== course.id || attempt.userId !== learner.id) {
    throw new AssessmentError("INVALID_ATTEMPT", "This assessment attempt is not valid. Start a new one.", 400);
  }
  if (Date.now() > attempt.exp) {
    throw new AssessmentError("ATTEMPT_EXPIRED", "Time is up for this attempt. Start a new one.", 410);
  }
  if (!Array.isArray(answers) || answers.length !== attempt.questions.length) {
    throw new AssessmentError("INVALID_ANSWERS", "Answer every question before submitting.", 400);
  }

  // One grading per token.
  const tag = attemptTag(attempt.jti);
  if (grading.has(attempt.jti)) {
    throw new AssessmentError("ATTEMPT_ALREADY_GRADED", "This attempt was already submitted.", 409);
  }
  grading.add(attempt.jti);
  try {
    return await gradeAttempt(course, learner, attempt, answers as unknown[], tag);
  } finally {
    grading.delete(attempt.jti);
  }
}

async function gradeAttempt(
  course: CertificateCourse,
  learner: CertificateLearner,
  attempt: SealedAttempt,
  answers: unknown[],
  tag: string,
) {
  const already = await prisma.quizResult.findFirst({
    where: { userId: learner.id, courseId: course.id, quizType: COURSE_ASSESSMENT_TYPE, topicsCovered: tag },
    select: { id: true },
  });
  if (already) {
    throw new AssessmentError("ATTEMPT_ALREADY_GRADED", "This attempt was already submitted.", 409);
  }
  // Attempts that were started earlier and held back still count against the limit.
  const window = await attemptWindow(course.id, learner.id);
  if (window.attemptsLeft === 0) {
    throw new AssessmentError("ATTEMPT_LIMIT", "You have used today's attempts. Review the lessons and try again later.", 429, {
      nextAttemptAt: window.nextAttemptAt,
    });
  }

  const graded = attempt.questions.map((q, index) => {
    const raw = answers[index];
    // null / out of range = unanswered = wrong.
    const picked = Number.isInteger(raw) && (raw as number) >= 0 && (raw as number) < q.options.length ? (raw as number) : null;
    return { q, picked, correct: picked !== null && picked === q.answer };
  });
  const score = graded.filter((g) => g.correct).length;
  const total = graded.length;
  const accuracy = Math.round((score / total) * 10000) / 100;
  const passed = accuracy >= ASSESSMENT_PASS_MARK;

  await prisma.quizResult.create({
    data: {
      userId: learner.id,
      userEmail: learner.email,
      courseId: course.id,
      quizType: COURSE_ASSESSMENT_TYPE,
      topic: certificateCourseName(course),
      topicsCovered: tag,
      subtopics: [],
      questions: graded.map((g, index) => ({
        id: index,
        question: g.q.question,
        options: g.q.options,
        correctAnswer: g.q.options[g.q.answer],
        selectedAnswer: g.picked === null ? null : g.q.options[g.picked],
        isCorrect: g.correct,
        explanation: g.q.explanation || null,
        isAiGenerated: true,
        questionType: "multiple_choice",
      })),
      score,
      totalQuestions: total,
      accuracy,
      timeSpent: 0,
      completed: true,
      failedQuestionIds: graded.flatMap((g, index) => (g.correct ? [] : [String(index)])),
      createdAt: new Date(),
    } as never,
  });

  const after = await attemptWindow(course.id, learner.id);
  return {
    passed,
    score,
    totalQuestions: total,
    accuracy: Math.round(accuracy),
    passMark: ASSESSMENT_PASS_MARK,
    attemptsLeft: after.attemptsLeft,
    nextAttemptAt: after.nextAttemptAt,
    // The review is shown only after grading, so it can include the key.
    review: graded.map((g, index) => ({
      id: index,
      question: g.q.question,
      options: g.q.options,
      selected: g.picked,
      correct: g.q.answer,
      isCorrect: g.correct,
      explanation: g.q.explanation,
    })),
  };
}
