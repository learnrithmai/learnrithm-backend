/**
 * Server-side checks for a solo quiz save (POST /quiz/save-result and the MCP
 * submit_quiz_answers tool):
 *
 * - the score and question count come from the questions actually sent, not
 *   from the client's `score` / `totalQuestions` (one question claimed as 100
 *   paid 293 XP);
 * - the same quiz (same questions and answers) saved again is a double submit
 *   within `quizSaveDuplicateMs` (409), and pays no XP within
 *   `quizSaveRepayAfterMs`. The claim lives in Mongo (xp_quiz_save_claims), so
 *   it holds across server instances, unlike the old in-memory map.
 */
import crypto from "crypto";
import { XP_ECONOMY } from "@/config/xpEconomy";
import { XP_COLLECTIONS, xpDate, xpFindAndModify, xpFindOne, xpInsert, xpDelete, xpUpdate } from "@/services/xp/xpStore";
import logger from "@/utils/chalkLogger";

/** A request the client got wrong: answered 400. */
export class QuizInputError extends Error {
  status = 400;
  constructor(message: string) {
    super(message);
    this.name = "QuizInputError";
  }
}

const norm = (v: unknown) => String(v ?? "").trim().toLowerCase();

/**
 * Is each question right? Compares the given answer with the correct one when
 * both are there (a client `isCorrect` is used only when they are not); null
 * when neither tells.
 */
export function questionCorrectness(questions: unknown[]): Array<boolean | null> {
  return questions.map((raw) => {
    const q = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const hasCorrect = q.correctAnswer !== undefined && q.correctAnswer !== null && norm(q.correctAnswer) !== "";
    if (hasCorrect && ("userAnswer" in q || "selectedAnswer" in q)) {
      const given = q.userAnswer ?? q.selectedAnswer;
      return given !== null && given !== undefined && norm(given) !== "" && norm(given) === norm(q.correctAnswer);
    }
    return typeof q.isCorrect === "boolean" ? q.isCorrect : null;
  });
}

/**
 * The score and total a solo quiz is paid for. `totalQuestions` must equal the
 * number of questions sent (at most `maxQuizQuestions`); the score is counted
 * from the questions, and only where a question cannot be checked does the
 * client's score fill in (never above the questions that could be right).
 */
export function reconcileSoloQuiz(input: { score: number; totalQuestions: number; questions: unknown[] }): { score: number; totalQuestions: number } {
  const n = input.questions.length;
  const max = XP_ECONOMY.maxQuizQuestions;
  if (n < 1) throw new QuizInputError("questions must contain at least one question");
  if (n > max) throw new QuizInputError(`A quiz can have at most ${max} questions`);
  if (input.totalQuestions !== n) {
    throw new QuizInputError(`totalQuestions (${input.totalQuestions}) must equal the number of questions sent (${n})`);
  }
  const marks = questionCorrectness(input.questions);
  const right = marks.filter((m) => m === true).length;
  const unknown = marks.filter((m) => m === null).length;
  const claimed = Math.min(Math.max(0, Math.floor(input.score)), n);
  const score = unknown === 0 ? right : Math.min(claimed, right + unknown);
  return { score, totalQuestions: n };
}

/** A stable hash of the quiz content: topic + each question's text, correct answer and given answer. */
export function quizContentHash(topic: string, questions: unknown[]): string {
  const rows = questions.map((raw) => {
    const q = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    return [norm(q.question), norm(q.correctAnswer), norm(q.userAnswer ?? q.selectedAnswer), typeof q.isCorrect === "boolean" ? q.isCorrect : null];
  });
  return crypto.createHash("sha256").update(JSON.stringify([norm(topic), rows])).digest("hex").slice(0, 40);
}

interface SaveClaimDoc {
  _id: string;
  userId: string;
  paidAtMs: number;
  lastAtMs: number;
}

export type SaveClaim =
  | { verdict: "duplicate" }
  | { verdict: "pay" | "no_pay"; /** Undo a paying claim when the save did not go through. */ release: () => Promise<void> };

// Fallback when the claim store is unreachable (per instance, as before).
const memory = new Map<string, number>();

/** Claim this quiz content for `userId` (see the module comment). Never throws. */
export async function claimQuizSave(userId: string, topic: string, questions: unknown[], nowMs: number = Date.now()): Promise<SaveClaim> {
  const id = `${userId}:${quizContentHash(topic, questions)}`;
  const expiresAt = xpDate(nowMs + XP_ECONOMY.quizSaveRepayAfterMs);
  const noop = async () => undefined;
  try {
    if (await xpInsert(XP_COLLECTIONS.quizSaveClaims, { _id: id, userId, paidAtMs: nowMs, lastAtMs: nowMs, expiresAt })) {
      return { verdict: "pay", release: () => xpDelete(XP_COLLECTIONS.quizSaveClaims, { _id: id, paidAtMs: nowMs }).then(() => undefined).catch(() => undefined) };
    }
    // Seen before: a double submit, a repeat inside the window, or one after it.
    const prior = await xpFindAndModify<SaveClaimDoc>(
      XP_COLLECTIONS.quizSaveClaims,
      { _id: id, lastAtMs: { $lte: nowMs - XP_ECONOMY.quizSaveDuplicateMs } },
      { $set: { lastAtMs: nowMs, expiresAt } },
      { returnNew: false }
    );
    if (!prior) return { verdict: "duplicate" };
    if (prior.paidAtMs > nowMs - XP_ECONOMY.quizSaveRepayAfterMs) return { verdict: "no_pay", release: noop };
    const repaid = await xpFindAndModify<SaveClaimDoc>(
      XP_COLLECTIONS.quizSaveClaims,
      { _id: id, paidAtMs: prior.paidAtMs },
      { $set: { paidAtMs: nowMs } }
    );
    if (!repaid) return { verdict: "no_pay", release: noop };
    return {
      verdict: "pay",
      release: () =>
        xpUpdate(XP_COLLECTIONS.quizSaveClaims, { _id: id, paidAtMs: nowMs }, { $set: { paidAtMs: prior.paidAtMs } })
          .then(() => undefined)
          .catch(() => undefined),
    };
  } catch (err) {
    logger.warn("XP", `quiz save claim store unavailable: ${err instanceof Error ? err.message : String(err)}`);
    const last = memory.get(id);
    if (typeof last === "number" && nowMs - last < XP_ECONOMY.quizSaveDuplicateMs) return { verdict: "duplicate" };
    memory.set(id, nowMs);
    if (memory.size > 10_000) memory.clear();
    return { verdict: "pay", release: noop };
  }
}

/** Test hook: read a claim. */
export const __readQuizSaveClaim = (userId: string, topic: string, questions: unknown[]) =>
  xpFindOne<SaveClaimDoc>(XP_COLLECTIONS.quizSaveClaims, { _id: `${userId}:${quizContentHash(topic, questions)}` });
