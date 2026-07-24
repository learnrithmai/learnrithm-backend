/**
 * Onboarding Sample Controller (Phase 1, RC-1)
 *
 * Serves ONE curated, non-secret sample question for the pre-signup onboarding
 * flow. The mobile app renders the question, grades client-side, and shows the
 * result before the paywall — giving users a real taste of product value.
 *
 * Design constraints (see audit B-8 / RC-1):
 *  - PUBLIC endpoint (no auth) — called before the user even signs up.
 *  - NO AI call — questions are a static, curated bank (bounded cost/abuse surface).
 *  - NO DB read/write, NO schema change.
 *  - The full question (including `correctAnswer` + `explanation`) is returned;
 *    sample questions are non-secret because grading happens locally on-device.
 */

import { Request, Response } from "express";
import { ONBOARDING_SAMPLE_QUESTIONS } from "@/data/onboardingSampleQuestions";

/**
 * Pick a uniformly-random element from a non-empty array.
 * Falls back to the first element if the array is somehow empty (defensive).
 */
function pickRandom<T>(items: T[]): T {
  if (items.length === 0) {
    throw new Error("pickRandom: empty array");
  }
  const idx = Math.floor(Math.random() * items.length);
  return items[idx];
}

/**
 * GET /api/v2/quiz/onboarding-sample
 *
 * Query params:
 *   - subject (optional): e.g. "maths", "Biology", "  physics  ". Normalized to
 *     lowercase + trimmed. Unknown/missing subject → a generic question.
 *   - level   (optional): accepted for forward-compat (e.g. "igcse", "gcse") but
 *     not yet used to filter — the bank is currently level-agnostic.
 *
 * Response: 200 with a single question object:
 *   { id, subject, question, options, correctAnswer, explanation, difficulty }
 */
export const getOnboardingSample = async (req: Request, res: Response): Promise<void> => {
  const rawSubject = typeof req.query.subject === "string" ? req.query.subject : "";
  const normalized = rawSubject.trim().toLowerCase();

  const subjectBank = ONBOARDING_SAMPLE_QUESTIONS.bySubject[normalized];
  const question =
    subjectBank && subjectBank.length > 0
      ? pickRandom(subjectBank)
      : pickRandom(ONBOARDING_SAMPLE_QUESTIONS.generic);

  res.status(200).json(question);
};
