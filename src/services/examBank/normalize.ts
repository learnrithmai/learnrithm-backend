/**
 * Exam Bank normalizer — the single canonical question contract every ingest
 * source must map into before anything touches the database
 * (spec: docs/EXAM_BANK_INTEGRATION_PLAN.md §3.2).
 *
 * `toCanonicalQuestion` is deliberately pure and dependency-free so every
 * adapter (Parquet/JSONL/PDF scrapers, …) shares one validation path:
 * strings are trimmed and internally de-whitespaced, options must be 2–6
 * non-empty unique values, and the correct answer must resolve to exactly
 * one option — either verbatim via `correctAnswer`, or via a letter
 * ('A'/'a'/'B'/…) / 0-based numeric index in `correctOption`.
 *
 * `hashQuestion` derives the idempotent `contentHash` dedup key (unique in
 * ExamBankQuestion): sha256 of the lowercased question + SORTED options, so
 * the same question arriving with shuffled options from two sources lands on
 * one row.
 */

import { createHash } from "node:crypto";

export interface CanonicalQuestion {
  question: string;
  options: string[];
  correctAnswer: string;
  explanation?: string;
  difficulty?: "easy" | "medium" | "hard";
  imageUrl?: string;
}

export type CanonicalQuestionResult =
  | { ok: true; value: CanonicalQuestion }
  | { ok: false; error: string };

/** Minimum/maximum option count for a well-formed MCQ. */
export const MIN_OPTIONS = 2;
export const MAX_OPTIONS = 6;

/** Trim + collapse all internal whitespace runs to single spaces. */
function clean(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validate + normalize a raw question object into the canonical shape.
 * Returns a discriminated result — callers log the error and skip the row
 * (never partially insert).
 */
export function toCanonicalQuestion(raw: unknown): CanonicalQuestionResult {
  if (!isRecord(raw)) {
    return { ok: false, error: "raw question must be a non-null object" };
  }

  // ── question ────────────────────────────────────────────────
  if (typeof raw.question !== "string") {
    return { ok: false, error: "question must be a string" };
  }
  const question = clean(raw.question);
  if (!question) {
    return { ok: false, error: "question is empty after trimming" };
  }

  // ── options ─────────────────────────────────────────────────
  if (!Array.isArray(raw.options)) {
    return { ok: false, error: "options must be an array" };
  }
  if (raw.options.length < MIN_OPTIONS || raw.options.length > MAX_OPTIONS) {
    return {
      ok: false,
      error: `options count must be ${MIN_OPTIONS}–${MAX_OPTIONS}, got ${raw.options.length}`,
    };
  }
  const options: string[] = [];
  for (const option of raw.options) {
    if (typeof option !== "string") {
      return { ok: false, error: "every option must be a string" };
    }
    const cleaned = clean(option);
    if (!cleaned) {
      return { ok: false, error: "an option is empty after trimming" };
    }
    options.push(cleaned);
  }
  if (new Set(options).size !== options.length) {
    return { ok: false, error: "options are not unique" };
  }

  // ── correctAnswer / correctOption ───────────────────────────
  // Primary path: `correctAnswer` must equal one option verbatim (after the
  // same whitespace cleaning). Fallback: `correctOption` carries a letter
  // ('A'/'a'/'B'/…) or a 0-based numeric index into options.
  let correctAnswer: string | undefined;
  if (raw.correctAnswer !== undefined && raw.correctAnswer !== null) {
    if (typeof raw.correctAnswer !== "string") {
      return { ok: false, error: "correctAnswer must be a string" };
    }
    const candidate = clean(raw.correctAnswer);
    if (options.includes(candidate)) {
      correctAnswer = candidate;
    }
  }

  if (correctAnswer === undefined && raw.correctOption !== undefined && raw.correctOption !== null) {
    const correctOption = raw.correctOption;
    let index = -1;
    if (typeof correctOption === "string" && /^[A-Za-z]$/.test(correctOption)) {
      index = correctOption.toUpperCase().charCodeAt(0) - "A".charCodeAt(0);
    } else if (
      typeof correctOption === "number" &&
      Number.isInteger(correctOption) &&
      correctOption >= 0
    ) {
      index = correctOption;
    }
    if (index < 0 || index >= options.length) {
      return {
        ok: false,
        error: `correctOption ${String(correctOption)} is out of range for ${options.length} options`,
      };
    }
    correctAnswer = options[index];
  }

  if (correctAnswer === undefined) {
    return {
      ok: false,
      error: "correctAnswer does not exactly match any option (and no usable correctOption index)",
    };
  }

  // ── explanation (optional) ──────────────────────────────────
  let explanation: string | undefined;
  if (raw.explanation !== undefined && raw.explanation !== null) {
    if (typeof raw.explanation !== "string") {
      return { ok: false, error: "explanation must be a string" };
    }
    const cleaned = clean(raw.explanation);
    // An explanation that cleans to nothing is treated as absent, not fatal.
    if (cleaned) explanation = cleaned;
  }

  // ── difficulty (optional, defaults to 'medium' downstream) ──
  let difficulty: CanonicalQuestion["difficulty"];
  if (raw.difficulty !== undefined && raw.difficulty !== null) {
    if (raw.difficulty === "easy" || raw.difficulty === "medium" || raw.difficulty === "hard") {
      difficulty = raw.difficulty;
    } else {
      return { ok: false, error: `difficulty must be easy|medium|hard, got "${String(raw.difficulty)}"` };
    }
  }

  // ── imageUrl (optional) ─────────────────────────────────────
  let imageUrl: string | undefined;
  if (raw.imageUrl !== undefined && raw.imageUrl !== null) {
    if (typeof raw.imageUrl !== "string") {
      return { ok: false, error: "imageUrl must be a string" };
    }
    const cleaned = clean(raw.imageUrl);
    if (cleaned) imageUrl = cleaned;
  }

  return {
    ok: true,
    value: {
      question,
      options,
      correctAnswer,
      ...(explanation !== undefined ? { explanation } : {}),
      ...(difficulty !== undefined ? { difficulty } : {}),
      ...(imageUrl !== undefined ? { imageUrl } : {}),
    },
  };
}

/**
 * Content-hash dedup key for ExamBankQuestion.contentHash.
 * Option ORDER is deliberately excluded (options are sorted first) so a
 * question re-ingested from a second source with shuffled options maps to
 * the same row. The answer is excluded too — same question text with a
 * corrected key updates in place via the hash-keyed upsert.
 */
export function hashQuestion(q: CanonicalQuestion): string {
  const material = `${q.question}||${[...q.options].sort().join("|")}`.toLowerCase();
  return createHash("sha256").update(material, "utf8").digest("hex");
}
