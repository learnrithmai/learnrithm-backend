/**
 * Onboarding Sample Controller (Phase 2 — AI value moment)
 *
 * Serves THREE sample questions for the pre-signup onboarding flow.
 *
 *  - Primary path: AI-generate questions on the user's ACTUAL subject via the
 *    centralized, cost-tracked OpenAI service (the same one POST /ai/generate-quiz
 *    uses — `openaiService.generateQuiz`), which runs on gpt-4o-mini by default
 *    (cheapest supported model). A relevant YouTube video is attached per
 *    question using the same `searchYouTubeVideos` helper the course flow uses.
 *  - Fallback path: if the AI call fails or returns invalid output, serve three
 *    questions from the static curated bank (`onboardingSampleQuestions.ts`) so
 *    the onboarding funnel never breaks.
 *
 * Design constraints (audit B-8 / RC-1):
 *  - PUBLIC endpoint (no auth) — called before the user even signs up.
 *  - Anonymous AI + YouTube calls → tightly rate-limited (onboardingRateLimiter,
 *    10 / hour / IP). Reuses the centralized AI service — no direct OpenAI
 *    client, cost-tracked via the service's internal monitoring.
 *  - The bank is KEPT as a fallback file (do not delete it).
 *  - NO DB read/write, NO schema change.
 *  - The full question (including `correctAnswer` + `explanation`) is returned;
 *    sample questions are non-secret because grading happens locally on-device.
 *  - `correctAnswer` is ALWAYS a 0-based numeric index into `options` (the mobile
 *    client grades by index). The AI service prompts for a letter ("A".."D") so
 *    each AI answer is resolved to an index before return.
 */

import { recordFallback } from '@/services/monitoring/dependencyWatch';
import { Request, Response } from "express";
import openaiService from "@/services/openai/openaiService";
import { searchYouTubeVideos } from "@/services/youtube/youtubeService";
import logger from "@/utils/chalkLogger";
import {
  ONBOARDING_SAMPLE_QUESTIONS,
  OnboardingSampleQuestion,
} from "@/data/onboardingSampleQuestions";

/** Number of questions served per onboarding request. */
const ONBOARDING_QUESTION_COUNT = 3;
/** Most questions a caller may ask for with ?count=. */
const MAX_ONBOARDING_QUESTION_COUNT = 5;

/**
 * Response question shape. Same as the bank's `OnboardingSampleQuestion` plus
 * an optional `explanationVideo` (a YouTube video id) attached for AI questions.
 * Bank-fallback questions omit it (the mobile client handles a missing video).
 */
type OnboardingResponseQuestion = OnboardingSampleQuestion & {
  explanationVideo?: string;
};

/**
 * Resolve an AI-returned `correctAnswer` to a 0-based numeric index into
 * `options`. The centralized quiz service prompts the model to return a letter
 * ("A".."D"), but it may also return an index or the option text. The mobile
 * client grades by index, so any non-resolvable value invalidates the question.
 *
 * Returns -1 if no valid index can be determined.
 */
function resolveCorrectAnswerIndex(answer: unknown, options: string[]): number {
  if (typeof answer === "number" && Number.isInteger(answer)) {
    return answer >= 0 && answer < options.length ? answer : -1;
  }
  if (typeof answer === "string") {
    const trimmed = answer.trim();
    // Letter form: "A", "b", ... (case-insensitive)
    if (trimmed.length === 1 && /^[a-zA-Z]$/.test(trimmed)) {
      const idx = trimmed.toUpperCase().charCodeAt(0) - 65;
      return idx >= 0 && idx < options.length ? idx : -1;
    }
    // Exact (case-insensitive) option-text match
    const lower = trimmed.toLowerCase();
    const idx = options.findIndex((o) => o.toLowerCase() === lower);
    if (idx !== -1) return idx;
  }
  return -1;
}

/**
 * Map a single AI-generated question object into the onboarding shape.
 * Returns null if the question fails ANY validation check:
 *  - non-empty `question`
 *  - `options.length >= 2`
 *  - `correctAnswer` resolves to a valid index
 *  - non-empty `explanation`
 */
function mapAiQuestion(
  raw: unknown,
  normalizedSubject: string,
  index: number,
): OnboardingResponseQuestion | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;

  const question = typeof r.question === "string" ? r.question.trim() : "";
  if (!question) return null;

  const options = Array.isArray(r.options)
    ? r.options
        .map((o) => (typeof o === "string" ? o.trim() : ""))
        .filter((o) => o.length > 0)
    : [];
  if (options.length < 2) return null;

  const correctAnswer = resolveCorrectAnswerIndex(r.correctAnswer, options);
  if (correctAnswer === -1) return null;

  const explanation =
    typeof r.explanation === "string" ? r.explanation.trim() : "";
  if (!explanation) return null;

  const difficulty: "easy" | "medium" =
    r.difficulty === "easy" || r.difficulty === "medium"
      ? r.difficulty
      : "easy";

  return {
    id: `ai-onboarding-${normalizedSubject || "generic"}-${index}`,
    subject: normalizedSubject || "general",
    question,
    options,
    correctAnswer,
    explanation,
    difficulty,
  };
}

/**
 * Build THREE fallback questions from the curated bank. Prefers the subject
 * bank; if it has fewer than three, pads with `generic` (cycling/repeating if
 * needed) so the count is always exactly three. Deterministic + predictable.
 */
function buildBankFallback(
  normalizedSubject: string,
): OnboardingResponseQuestion[] {
  const subjectBank =
    ONBOARDING_SAMPLE_QUESTIONS.bySubject[normalizedSubject] ?? [];
  const generic = ONBOARDING_SAMPLE_QUESTIONS.generic;
  const pool =
    subjectBank.length >= ONBOARDING_QUESTION_COUNT
      ? subjectBank
      : [...subjectBank, ...generic];
  // `generic` is always non-empty, so pool is never empty.
  return Array.from({ length: ONBOARDING_QUESTION_COUNT }, (_, i) => ({
    ...pool[i % pool.length],
  }));
}

/**
 * Attach a `explanationVideo` (YouTube video id) to each AI question using the
 * same `searchYouTubeVideos` helper the course-generation flow uses. Runs the
 * searches in parallel. Purely additive: any failure (no API key, API error,
 * empty results, thrown promise) → `explanationVideo = undefined` for that
 * question. A YouTube failure NEVER breaks the response.
 *
 * Query strategy: target the SPECIFIC concept the question teaches — the best
 * signal is the correct option's text (e.g. "Geography Nile tutorial"). This
 * pulls a focused, tutorial-style video for that exact concept rather than a
 * generic match on the (often long) question wording. The question text is
 * only used as a defensive fallback if the correct option is somehow empty.
 * Still ONE search per question, maxResults: 1 (unchanged YouTube cost).
 */
async function attachExplanationVideos(
  questions: OnboardingResponseQuestion[],
  promptSubject: string,
): Promise<OnboardingResponseQuestion[]> {
  if (questions.length === 0) return questions;

  const results = await Promise.allSettled(
    questions.map((q) => {
      // The resolved correct option's text is the concept the video should teach.
      const correctAnswerText = String(q.options[q.correctAnswer] ?? "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 60);
      const concept =
        correctAnswerText || q.question.replace(/\s+/g, " ").trim().slice(0, 80);
      const query = `${promptSubject} ${concept} tutorial`.trim();
      return searchYouTubeVideos(query, 1);
    }),
  );

  return questions.map((q, i) => {
    const result = results[i];
    let explanationVideo: string | undefined;
    if (result && result.status === "fulfilled") {
      const videos = result.value?.videos;
      if (Array.isArray(videos) && videos.length > 0 && videos[0].videoId) {
        explanationVideo = videos[0].videoId;
      }
    }
    return { ...q, explanationVideo };
  });
}

/**
 * GET /api/v2/quiz/onboarding-sample
 *
 * Query params:
 *   - subject (optional): e.g. "maths", "Biology", "  Geography  ". Trimmed;
 *     the trimmed ORIGINAL CASING is sent to the AI (it generalizes better from
 *     "Geography" than "geography"), while a lowercase key is used for any bank
 *     fallback lookup.
 *   - level   (optional): education level forwarded to the AI (e.g. "igcse").
 *
 * Response: 200 with an array of THREE questions:
 *   [{ id, subject, question, options, correctAnswer, explanation, difficulty,
 *      explanationVideo? }, ...]
 */
export const getOnboardingSample = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const rawSubject =
    typeof req.query.subject === "string" ? req.query.subject : "";
  const normalized = rawSubject.trim().toLowerCase();
  const promptSubject = rawSubject.trim(); // original case for the AI prompt
  const level =
    typeof req.query.level === "string" ? req.query.level.trim() : undefined;
  // Optional ?count= (1–5); the app asks for the default 3, the web signup 5.
  const requested = parseInt(String(req.query.count ?? ""), 10);
  const count = Number.isFinite(requested)
    ? Math.min(MAX_ONBOARDING_QUESTION_COUNT, Math.max(1, requested))
    : ONBOARDING_QUESTION_COUNT;

  // ── Primary: AI-generated questions on the user's subject ──────────────
  try {
    const aiResult = await openaiService.generateQuiz({ feature: "onboarding_sample",
      topic: promptSubject || "general knowledge",
      numberOfQuestions: count,
      difficulty: "easy",
      educationLevel: level,
    });

    let rawQuestions: unknown[] = [];
    try {
      const parsed = JSON.parse(aiResult.content);
      if (parsed && Array.isArray(parsed.questions)) {
        rawQuestions = parsed.questions;
      }
    } catch {
      // Non-JSON / unexpected shape → treat as no valid questions.
      rawQuestions = [];
    }

    const mapped = rawQuestions
      .map((q, i) => mapAiQuestion(q, normalized, i))
      .filter((q): q is OnboardingResponseQuestion => q !== null);

    if (mapped.length >= Math.min(count, ONBOARDING_QUESTION_COUNT)) {
      const questions = mapped.slice(0, count);
      const withVideos = await attachExplanationVideos(questions, promptSubject);
      res.status(200).json(withVideos);
      return;
    }

    logger.warn(
      "OnboardingSample",
      `AI returned fewer than ${ONBOARDING_QUESTION_COUNT} valid questions (got ${mapped.length}); falling back to bank.`,
    );
  } catch (error) {
    logger.warn(
      "OnboardingSample",
      "AI generateQuiz call failed; falling back to bank.",
      error instanceof Error ? error.message : String(error),
    );
    recordFallback("AI (onboarding quiz fallback)", error);
  }

  // ── Fallback: curated bank ─────────────────────────────────────────────
  res.status(200).json(buildBankFallback(normalized));
};
