/**
 * XP leveling — single source of truth for all XP math (server-authoritative).
 *
 * Replaces the three conflicting curves that existed across the codebase:
 *   - floor(xp / 500) + 1   (GamificationContext, quizXP.ts)
 *   - ×1.5 per level         (quizFlowController.completeTopic)
 *   - 100 · 1.2^(n-1)        (user-data-controller.updateLevel)
 *
 * Curve: polynomial xpForLevel(n) = round(40 · n^1.5), linearized (slope ≈ 329)
 * past level 30 so veterans never hit an exponential grind-wall. Early levels
 * are intentionally fast (L1→L2 in <1 quiz, L5 in ~5 quizzes) — the competence /
 * illusory-head-start hooks from motivation research (Kivetz 2006; SDT).
 *
 * Pure module — no FS/DB/React. Safe to unit-test and to share client-side.
 */

// ─── Curve constants ────────────────────────────────────────────────────────
const XP_BASE = 40;
const XP_EXPONENT = 1.5;
const LINEAR_CAP_LEVEL = 30;
// Slope of the polynomial at the cap: d/dn(40·n^1.5) = 60·√n ≈ 329 at n=30.
const LINEAR_CAP_SLOPE = Math.round(
  XP_BASE * XP_EXPONENT * Math.pow(LINEAR_CAP_LEVEL, XP_EXPONENT - 1)
);
const MAX_TABLE_LEVEL = 200; // precompute cumulative thresholds up to here

/** XP required to advance FROM level `n` TO level `n+1`. */
export function xpForLevel(n: number): number {
  if (n <= 0) return XP_BASE;
  if (n > LINEAR_CAP_LEVEL) {
    return xpForLevel(LINEAR_CAP_LEVEL) + LINEAR_CAP_SLOPE * (n - LINEAR_CAP_LEVEL);
  }
  return Math.round(XP_BASE * Math.pow(n, XP_EXPONENT));
}

// Cumulative XP needed to REACH level `n` (total XP at the start of level n).
// Level 1 starts at 0 XP.
const CUMULATIVE: number[] = (() => {
  const arr = [0];
  let cum = 0;
  for (let l = 1; l <= MAX_TABLE_LEVEL; l++) {
    arr[l] = cum;
    cum += xpForLevel(l);
  }
  return arr;
})();

/** Total XP required to reach the start of `level`. */
export function cumulativeXpForLevel(level: number): number {
  if (level <= 1) return 0;
  if (level > MAX_TABLE_LEVEL) {
    return CUMULATIVE[MAX_TABLE_LEVEL] + (level - MAX_TABLE_LEVEL) * xpForLevel(MAX_TABLE_LEVEL);
  }
  return CUMULATIVE[level];
}

export interface LevelInfo {
  level: number;
  currentLevelStartXp: number;
  nextLevelXp: number; // xpForLevel(level)
  nextLevelThreshold: number; // cumulative XP to reach next level
  xpIntoLevel: number;
  xpToNextLevel: number;
  progressPct: number; // 0–100 within current level
}

/** Derive full level info from a total XP amount (binary search on the table). */
export function levelFromXp(totalXp: number): LevelInfo {
  const xp = Math.max(0, Math.floor(totalXp));
  let lo = 1;
  let hi = MAX_TABLE_LEVEL;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (cumulativeXpForLevel(mid) <= xp) lo = mid;
    else hi = mid - 1;
  }
  const level = lo;
  const currentLevelStartXp = cumulativeXpForLevel(level);
  const nextLevelXp = xpForLevel(level);
  const nextLevelThreshold = currentLevelStartXp + nextLevelXp;
  const xpIntoLevel = xp - currentLevelStartXp;
  const xpToNextLevel = Math.max(0, nextLevelThreshold - xp);
  const progressPct = nextLevelXp > 0 ? Math.min(100, (xpIntoLevel / nextLevelXp) * 100) : 100;
  return { level, currentLevelStartXp, nextLevelXp, nextLevelThreshold, xpIntoLevel, xpToNextLevel, progressPct };
}

// ─── Quiz XP award (mirrors + extends the existing rubric) ───────────────────

export type QuizDifficulty = 'easy' | 'medium' | 'hard' | string;

export interface QuizXPInput {
  accuracy: number; // 0–100
  difficulty?: QuizDifficulty;
  totalQuestions: number;
  correctAnswers: number;
  timeSpent?: number; // seconds
  currentStreak?: number; // day streak (drives the streak multiplier)
  isPerfectScore?: boolean;
  isReview?: boolean; // revisiting a topic untouched >7d → spaced-review bonus
  firstAttemptCount?: number; // questions correct on first attempt
}

export interface QuizXPAward {
  breakdown: {
    correct: number;
    difficultyBonus: number;
    accuracyTier: number;
    completion: number;
    perfect: number;
    firstAttempt: number;
    speed: number;
    streakMultiplier: number;
    spacedReview: number;
    lucky: number;
  };
  baseTotal: number; // before streak multiplier + lucky
  total: number; // final XP to award
  coinsGained: number;
}

const DIFFICULTY_MULT: Record<string, number> = { easy: 1.0, medium: 1.3, hard: 1.6 };
const ACCURACY_TIERS = [
  { min: 90, bonus: 30 },
  { min: 75, bonus: 15 },
  { min: 50, bonus: 5 },
];
const COMPLETION_XP = 15;
const PERFECT_BONUS = 25;
const FIRST_ATTEMPT_XP = 3;
const SPEED_MAX = 25;
const SPEED_TARGET_SEC_PER_Q = 20;
const STREAK_MULT_CAP = 1.5;
const LUCKY_CHANCE = 0.15;
const LUCKY_MIN = 20;
const LUCKY_MAX = 50;

/** Daily-streak multiplier: +5% per streak day, capped at +50% (10 days).
 *  Same rule as services/xp/xpMath.streakBonusMultiplier (config/xpEconomy.ts).
 *  Negative streaks are clamped to 0 so a corrupt payload can never produce a
 *  sub-unit multiplier (which would unfairly dock XP). */
export function streakMultiplier(currentStreak = 0): number {
  const safeStreak = Math.max(0, Math.floor(currentStreak || 0));
  return Math.min(STREAK_MULT_CAP, 1 + safeStreak * 0.05);
}

/** Variable-ratio "Lucky XP" — ~15% of rolls grant a surprise +20–50 bonus. */
export function rollLuckyXp(rand: number = Math.random()): number {
  if (rand >= LUCKY_CHANCE) return 0;
  const span = LUCKY_MAX - LUCKY_MIN + 1;
  return LUCKY_MIN + Math.floor((rand / LUCKY_CHANCE) * span);
}

export function calculateQuizXPAward(
  input: QuizXPInput,
  opts?: { luckyXp?: number }
): QuizXPAward {
  const {
    accuracy,
    difficulty = 'medium',
    totalQuestions,
    correctAnswers,
    timeSpent = 0,
    currentStreak = 0,
    isPerfectScore = false,
    isReview = false,
    firstAttemptCount = 0,
  } = input;

  // ── Defensive clamping: callers (quiz-result-controller, quizFlowController)
  // pass through values that originate from the request body / DB. A malformed
  // payload (negative counts, NaN accuracy, score > total) must never produce
  // nonsensical XP. We clamp every input to its valid range so the rubric is
  // robust against bad data without needing caller-side validation.
  const safeTotal = Math.max(0, Math.floor(totalQuestions || 0));
  const safeCorrect = Math.max(0, Math.min(Math.floor(correctAnswers || 0), safeTotal));
  const safeAccuracy = Math.max(0, Math.min(Number.isFinite(accuracy) ? accuracy : 0, 100));
  const safeTime = Math.max(0, Math.floor(timeSpent || 0));
  const safeFirstAttempt = Math.max(0, Math.min(Math.floor(firstAttemptCount || 0), safeCorrect));

  const correct = safeCorrect * 10;
  const mult = DIFFICULTY_MULT[difficulty] ?? 1.3;
  const difficultyBonus = Math.round(correct * (mult - 1));
  const accuracyTier = ACCURACY_TIERS.find((t) => safeAccuracy >= t.min)?.bonus ?? 0;
  const completion = safeTotal > 0 ? COMPLETION_XP : 0;
  const perfect = isPerfectScore || safeAccuracy >= 100 ? PERFECT_BONUS : 0;
  const firstAttempt = safeFirstAttempt * FIRST_ATTEMPT_XP;

  let speed = 0;
  if (safeTotal > 0 && safeTime > 0) {
    const secPerQ = safeTime / safeTotal;
    if (secPerQ < SPEED_TARGET_SEC_PER_Q) {
      speed = Math.min(SPEED_MAX, Math.round((SPEED_TARGET_SEC_PER_Q - secPerQ) * safeTotal * 0.5));
    }
  }

  const spacedReview = isReview ? Math.round((correct + difficultyBonus) * 0.5) : 0;
  const lucky = Math.max(0, opts?.luckyXp ?? 0);

  const baseTotal = correct + difficultyBonus + accuracyTier + completion + perfect + firstAttempt + speed + spacedReview;
  const multStreak = streakMultiplier(currentStreak);
  const streakAdjusted = Math.round(baseTotal * multStreak);
  const total = streakAdjusted + lucky; // lucky is a flat bonus on top

  return {
    breakdown: {
      correct,
      difficultyBonus,
      accuracyTier,
      completion,
      perfect,
      firstAttempt,
      speed,
      streakMultiplier: multStreak,
      spacedReview,
      lucky,
    },
    baseTotal,
    total,
    coinsGained: 0, // coins are granted separately on level-up (see applyXp)
  };
}

// ─── Applying an XP delta (level-up detection + coin grants) ─────────────────

/** Coins granted on reaching a level (funds the power-up economy). */
export function coinsForLevelUp(newLevel: number): number {
  return newLevel * 5;
}

export interface XpApplicationResult {
  previousTotalXp: number;
  newTotalXp: number;
  previousLevel: number;
  newLevel: number;
  nextLevelThreshold: number;
  leveledUp: boolean;
  levelsGained: number;
  coinsFromLevelUp: number;
}

/** Apply an XP delta to a current total → new state + leveledUp flag + coin grant. */
export function applyXp(
  currentTotalXp: number,
  awardXp: number,
  _currentLevel?: number // accepted for API compatibility; level is always derived from XP
): XpApplicationResult {
  const before = levelFromXp(currentTotalXp);
  const newTotalXp = Math.max(0, currentTotalXp + awardXp);
  const after = levelFromXp(newTotalXp);
  const leveledUp = after.level > before.level;
  const levelsGained = after.level - before.level;
  return {
    previousTotalXp: currentTotalXp,
    newTotalXp,
    previousLevel: before.level,
    newLevel: after.level,
    nextLevelThreshold: after.nextLevelThreshold,
    leveledUp,
    levelsGained,
    coinsFromLevelUp: leveledUp ? coinsForLevelUp(after.level) : 0,
  };
}

// ─── Daily-task XP awards (login / quiz / lesson / etc.) ─────────────────────
export const DAILY_TASK_XP: Record<string, number> = {
  daily_login: 10,
  complete_quiz: 25,
  get_80_percent: 30,
  complete_lesson: 20,
  maintain_streak: 15,
};

export function dailyTaskXp(taskType: string): number {
  return DAILY_TASK_XP[taskType] ?? 0;
}
