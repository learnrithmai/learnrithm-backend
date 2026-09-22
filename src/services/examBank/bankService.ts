/**
 * Exam Bank Service
 *
 * Business logic for the exam question bank (ExamBankExam / ExamBankQuestion).
 * No req/res here — controllers own HTTP concerns.
 *
 *  - getExamCatalog(): active exams + per-exam question counts (5-minute
 *    in-module count cache; Mongo is only hit after TTL expiry or after a
 *    bank write calls invalidateExamBankCache()).
 *  - generateBankQuiz(): pulls real ingested past-exam questions and emits the
 *    canonical quiz contract from services/quiz/quizGenerationService.ts:
 *      quiz:     { topic, difficulty, estimatedTimeMinutes, questions[] }
 *      question: { question, options, correctAnswer, explanation }
 *    Provenance columns (sourceDataset, contentHash, sourceRef, …) are never
 *    leaked into the response.
 */

import prisma from "@/config/db/prisma";
import { Prisma } from "@prisma/client";
import ApiError from "@/utils/apiError";
import logger from "@/utils/chalkLogger";

// ─── Errors ────────────────────────────────────────────────────

/** Typed 404 for missing exams / empty banks. Follows the repo's ApiError convention. */
export class ExamBankNotFoundError extends ApiError {
  constructor(message: string) {
    super(404, message);
    this.name = "ExamBankNotFoundError";
  }
}

// ─── Types ─────────────────────────────────────────────────────

export interface ExamSubject {
  id: string;
  name: string;
}

export interface ExamCatalogEntry {
  slug: string;
  name: string;
  category: string;
  region: string | null;
  subjects: ExamSubject[];
  years: string[];
  questionCount: number;
}

export interface BankQuizQuestion {
  question: string;
  options: string[];
  correctAnswer: string;
  explanation: string;
}

export interface BankQuiz {
  topic: string;
  difficulty: string;
  estimatedTimeMinutes: number;
  questions: BankQuizQuestion[];
}

export interface GenerateBankQuizParams {
  examSlug: string;
  subjectId?: string;
  year?: string;
  questionCount?: number;
  shuffle?: boolean;
}

// ─── Question-count cache (catalog) ────────────────────────────

const QUESTION_COUNT_TTL_MS = 5 * 60 * 1000;

let questionCountCache: { counts: Map<string, number>; fetchedAt: number } | null =
  null;

/** Invalidate the cached per-exam question counts. Any bank write (ingest,
 *  delete, …) routed through this service must call this so the catalog never
 *  serves stale counts. Safe to call at any time. */
export function invalidateExamBankCache(): void {
  questionCountCache = null;
}

async function getQuestionCounts(): Promise<Map<string, number>> {
  if (
    questionCountCache &&
    Date.now() - questionCountCache.fetchedAt < QUESTION_COUNT_TTL_MS
  ) {
    return questionCountCache.counts;
  }
  const grouped = await prisma.examBankQuestion.groupBy({
    by: ["examSlug"],
    _count: { _all: true },
  });
  const counts = new Map<string, number>(
    grouped.map((g) => [g.examSlug, g._count._all]),
  );
  questionCountCache = { counts, fetchedAt: Date.now() };
  return counts;
}

// ─── Helpers ───────────────────────────────────────────────────

/** Parse the subjects Json column into [{ id, name }]; tolerates junk. */
function parseSubjects(subjects: Prisma.JsonValue): ExamSubject[] {
  if (!Array.isArray(subjects)) return [];
  return subjects
    .filter(
      (s): s is { id: string; name: string } =>
        typeof s === "object" &&
        s !== null &&
        typeof (s as { id?: unknown }).id === "string" &&
        typeof (s as { name?: unknown }).name === "string",
    )
    .map((s) => ({ id: s.id, name: s.name }));
}

/** Fisher-Yates shuffle (in-place copy). */
function shuffled<T>(items: T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

// ─── Catalog ───────────────────────────────────────────────────

/**
 * Active exam catalog with per-exam question counts, sorted by name.
 * Drives the exam picker in both apps (replaces web's static exam-data.ts).
 */
export async function getExamCatalog(): Promise<ExamCatalogEntry[]> {
  const [exams, counts] = await Promise.all([
    prisma.examBankExam.findMany({ where: { isActive: true } }),
    getQuestionCounts(),
  ]);

  return exams
    .map((exam) => ({
      slug: exam.slug,
      name: exam.name,
      category: exam.category,
      region: exam.region,
      subjects: parseSubjects(exam.subjects),
      years: exam.years,
      questionCount: counts.get(exam.slug) ?? 0,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

// ─── Quiz generation ───────────────────────────────────────────

/**
 * Build a quiz from real ingested past-exam questions.
 *
 * Emits the canonical quiz contract: { topic, difficulty,
 * estimatedTimeMinutes, questions[] } where each question carries ONLY
 * { question, options, correctAnswer, explanation }.
 */
export async function generateBankQuiz(
  params: GenerateBankQuizParams,
): Promise<BankQuiz> {
  const { examSlug, subjectId, year } = params;

  // Clamp requested count into [1, 50].
  const requested = Math.floor(params.questionCount ?? 10);
  const clampedCount = Math.min(50, Math.max(1, requested));

  const exam = await prisma.examBankExam.findUnique({
    where: { slug: examSlug },
  });
  if (!exam || !exam.isActive) {
    throw new ExamBankNotFoundError("Exam not found");
  }

  const where: { examSlug: string; subjectId?: string; year?: string } = {
    examSlug,
  };
  if (subjectId) where.subjectId = subjectId;
  if (year) where.year = year;

  const rows = await prisma.examBankQuestion.findMany({ where });
  if (rows.length === 0) {
    throw new ExamBankNotFoundError(
      "No questions available for this exam/filter",
    );
  }

  const n = Math.min(clampedCount, rows.length);
  const selected = params.shuffle === false ? rows : shuffled(rows);

  const subjects = parseSubjects(exam.subjects);
  const subjectName = subjectId
    ? (subjects.find((s) => s.id === subjectId)?.name ?? null)
    : null;
  const topic = `${exam.name}${subjectName ? " — " + subjectName : ""}${year ? " (" + year + ")" : ""}`;

  const questions: BankQuizQuestion[] = selected
    .slice(0, n)
    .map((row) => ({
      question: row.question,
      options: row.options,
      correctAnswer: row.correctAnswer,
      explanation: row.explanation ?? "",
    }));

  logger.info(
    `[ExamBank] generated ${questions.length} questions for ${topic}` +
      ` (bank: ${rows.length} available)`,
  );

  return {
    topic,
    difficulty: "medium",
    estimatedTimeMinutes: Math.ceil(questions.length * 1.5),
    questions,
  };
}
