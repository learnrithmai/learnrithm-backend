/**
 * Mastery model for the developer API: a pure function from a student's
 * answers on one concept to what they have learned, how much they still
 * remember, and when they should review.
 *
 * It answers three different questions that one "score" would blur:
 *
 *  learned    Has the student got it? Bayesian Knowledge Tracing (Corbett &
 *             Anderson): each answer updates the probability, allowing for
 *             lucky guesses (1 in k on a k-option question) and careless
 *             slips. One right answer is NOT mastery (about 0.55); three in
 *             a row is (about 0.96).
 *  retention  Do they still remember it today? A forgetting curve whose
 *             slope depends on "stability" (the FSRS power curve). Stability
 *             grows when the student succeeds again after a gap, most when
 *             the memory had started to fade, and halves on a lapse. Repeats
 *             in the same sitting add nothing.
 *  spacing    Was it learned across separate days? Cramming in one sitting
 *             overstates learning (Roediger & Karpicke 2006; Rawson et al.
 *             2018), so mastery is capped until there are correct answers on
 *             three separate days.
 *
 * mastery = min(learned, spacing cap) × retention.
 * next review = when retention is predicted to fall to 90%.
 *
 * The constants are sensible defaults from the literature, not values fitted
 * to our own data. The Learnrithm apps still use services/mastery; this model
 * is used for partners' students only.
 */

export interface AnswerRow {
  /** 0 to 1. A plain right/wrong answer is 1 or 0. */
  score: number;
  /** When it was answered, ms. */
  at: number;
  difficulty?: string | null;
  /** Options on a multiple-choice question; null for open or unknown formats. */
  choices?: number | null;
}

export const MODEL = {
  PRIOR: 0.2,
  LEARN: 0.15,
  SLIP: 0.1,
  /** Chance of a right answer without knowing it, when the format is unknown. */
  GUESS_UNKNOWN: 0.2,
  /** Retention curve constants from FSRS: retention is 0.9 after `stability` days. */
  CURVE_FACTOR: 19 / 81,
  CURVE_POWER: -0.5,
  /** A new "day" of practice needs this long since the last one. */
  DAY_GAP_HOURS: 20,
  STABILITY_GAIN: { easy: 4, medium: 5, hard: 6 } as Record<string, number>,
  /** Highest mastery reachable with correct answers on 1, 2 and 3+ separate days. */
  SPACING_CAP: [0.6, 0.75, 1],
  REVIEW_AT_RETENTION: 0.9,
} as const;

export interface MasteryEstimate {
  mastery: number;
  learned: number;
  retention: number;
  /** Days until retention falls to 90%: grows as the memory gets stronger. */
  stabilityDays: number;
  /** Separate days with a correct answer. */
  spacedDays: number;
  attempts: number;
  correct: number;
  incorrect: number;
  /** How much to trust the estimate: needs both enough answers and enough days. */
  confidence: number;
  trend: 'improving' | 'stable' | 'declining';
  lastPracticed: number;
  nextReviewAt: number;
  reviewDue: boolean;
}

const DAY = 86_400_000;
const clamp01 = (n: number) => Math.max(0, Math.min(1, n));

export function retentionAfter(days: number, stabilityDays: number): number {
  return Math.pow(1 + (MODEL.CURVE_FACTOR * Math.max(days, 0)) / Math.max(stabilityDays, 0.1), MODEL.CURVE_POWER);
}

function bktStep(learned: number, isCorrect: boolean, guess: number): number {
  const posterior = isCorrect
    ? (learned * (1 - MODEL.SLIP)) / (learned * (1 - MODEL.SLIP) + (1 - learned) * guess)
    : (learned * MODEL.SLIP) / (learned * MODEL.SLIP + (1 - learned) * (1 - guess));
  return posterior + (1 - posterior) * MODEL.LEARN;
}

export function estimate(rows: AnswerRow[], now: number = Date.now()): MasteryEstimate | null {
  if (!rows.length) return null;
  const ordered = [...rows].sort((a, b) => a.at - b.at);
  let learned: number = MODEL.PRIOR;
  let stability = 1;
  let spacedDays = 0;
  let lastSpacedAt = -Infinity;
  let lastAt = ordered[0].at;
  let correct = 0;
  const history: number[] = [];

  for (const row of ordered) {
    const isCorrect = row.score >= 0.5;
    const guess = row.choices && row.choices >= 2 ? Math.min(0.5, 1 / row.choices) : MODEL.GUESS_UNKNOWN;
    learned = bktStep(learned, isCorrect, guess);
    history.push(learned);
    if (isCorrect) {
      correct += 1;
      // Only a success after a real gap strengthens the memory.
      if (row.at - lastSpacedAt >= MODEL.DAY_GAP_HOURS * 3_600_000) {
        if (spacedDays > 0) {
          const remembered = retentionAfter((row.at - lastAt) / DAY, stability);
          const gain = MODEL.STABILITY_GAIN[(row.difficulty ?? 'medium').toLowerCase()] ?? MODEL.STABILITY_GAIN.medium;
          stability *= 1 + gain * (1 - remembered);
        }
        spacedDays += 1;
        lastSpacedAt = row.at;
      }
    } else {
      stability = Math.max(1, stability * 0.5);
    }
    lastAt = row.at;
  }

  const attempts = ordered.length;
  const retention = retentionAfter((now - lastAt) / DAY, stability);
  const cap = MODEL.SPACING_CAP[Math.min(spacedDays, MODEL.SPACING_CAP.length) - 1] ?? MODEL.SPACING_CAP[0];
  const mastery = clamp01(Math.min(learned, cap) * retention);
  let trend: MasteryEstimate['trend'] = 'stable';
  if (attempts >= 4) {
    const delta = learned - history[attempts - 4];
    trend = delta > 0.1 ? 'improving' : delta < -0.1 ? 'declining' : 'stable';
  }
  const nextReviewAt = Math.round(lastAt + stability * DAY);
  return {
    mastery,
    learned: clamp01(learned),
    retention: clamp01(retention),
    stabilityDays: stability,
    spacedDays,
    attempts,
    correct,
    incorrect: attempts - correct,
    confidence: clamp01(0.6 * Math.min(1, attempts / 8) + 0.4 * Math.min(1, spacedDays / 3)),
    trend,
    lastPracticed: lastAt,
    nextReviewAt,
    reviewDue: nextReviewAt <= now,
  };
}
