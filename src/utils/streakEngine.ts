/**
 * streakEngine — Duolingo-style daily streak logic (single source of truth).
 *
 * The streak lives on `UserProgress.currentStreak/maxStreak/lastActive`.
 * This module is the pure algorithm: given the previous state + a timestamp +
 * the user's timezone, compute the new streak, whether it extended/broke, and
 * whether a Streak Freeze covered the miss. Call it on the first activity of
 * the user's LOCAL day (login, quiz, lesson). It is idempotent (same-day
 * re-calls produce no change).
 *
 * Timezone-aware via `Intl.DateTimeFormat` (no external TZ library needed):
 * the streak "day" boundary is the user's local midnight, not UTC.
 */

// ─── Timezone helpers (built-in Intl, no deps) ───────────────────────────────

/** Returns the local calendar day as "YYYY-MM-DD" for a Date in a timezone. */
export function localDayString(date: Date, timezone?: string | null): string {
  const tz = timezone || 'UTC';
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(date);
  } catch {
    return new Intl.DateTimeFormat('en-CA', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(date);
  }
}

/**
 * UTC-midnight `Date` for the calendar day `localDayString` names — i.e. the
 * START of the user's LOCAL day expressed as a UTC instant. Use this as the
 * storage/partition key for per-day rows (e.g. `UserDailyTask.date`) so
 * "one row per day" means one row per LOCAL day — the exact same boundary
 * `advanceDayStreak` advances on. It is a day key only; never compare it
 * against wall-clock times.
 */
export function localDayStartUtc(date: Date, timezone?: string | null): Date {
  return new Date(localDayString(date, timezone) + 'T00:00:00Z');
}

/** The user's current local hour (0–23) for scheduling the evening sweep. */
export function localHour(date: Date, timezone?: string | null): number {
  const tz = timezone || 'UTC';
  try {
    return parseInt(
      new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        hour: 'numeric',
        hour12: false,
      }).format(date),
      10
    ) % 24;
  } catch {
    return date.getHours();
  }
}

/** Whole days from dayA to dayB (positive = dayB is later). Both "YYYY-MM-DD".
 *  Returns 0 if either string is unparseable (defensive against corrupt input
 *  — never NaN — so downstream comparisons remain well-defined). */
function daysBetween(dayA: string, dayB: string): number {
  const a = new Date(dayA + 'T00:00:00Z');
  const b = new Date(dayB + 'T00:00:00Z');
  if (isNaN(a.getTime()) || isNaN(b.getTime())) return 0;
  return Math.round((b.getTime() - a.getTime()) / 86_400_000);
}

// ─── Constants ───────────────────────────────────────────────────────────────

export const STREAK_FREEZE_CAP = 2;
export const STREAK_FREEZE_COST_COINS = 100;
export const STREAK_RESTORE_COST_COINS = 200;
export const STREAK_RESTORE_WINDOW_HOURS = 48;
export const STREAK_MILESTONES = [3, 7, 14, 30, 60, 90, 180, 365];

/** Is this streak length a celebration-worthy milestone? */
export function isStreakMilestone(streak: number): boolean {
  if (STREAK_MILESTONES.includes(streak)) return true;
  return streak > 365 && streak % 25 === 0; // every 25 days past a year
}

// ─── advanceDayStreak — the core algorithm ───────────────────────────────────

export interface AdvanceStreakInput {
  prevStreak: number;
  prevMaxStreak: number;
  lastActive: Date | null;
  now?: Date;
  timezone?: string | null;
  freezeCount?: number;
}

export interface AdvanceStreakResult {
  newStreak: number;
  newMaxStreak: number;
  newLastActive: Date;
  previousStreak: number;
  extended: boolean; // streak incremented (+1)
  broke: boolean; // streak reset to 1 (missed day, no freeze)
  freezesConsumed: number;
  freezePreserved: boolean; // a freeze covered the miss (streak held)
  isMilestone: boolean; // new streak is a milestone
}

/**
 * Advance the day-streak. Idempotent per local day:
 *   - same local day → no change (a streak of 0 starts at 1)
 *   - yesterday → +1 (extended)
 *   - ≥2 days ago → missed; freeze covers if enough, else breaks to 1
 */
export function advanceDayStreak(input: AdvanceStreakInput): AdvanceStreakResult {
  // ── Defensive clamping: prevStreak/prevMaxStreak/freezeCount come from DB
  // rows that can drift negative under corrupt state (manual SQL, partial
  // migration, race). Clamp at the boundary so the algorithm is robust.
  const prevStreak = Math.max(0, Math.floor(input.prevStreak || 0));
  const prevMaxStreak = Math.max(0, Math.floor(input.prevMaxStreak || 0));
  const freezeCount = Math.max(0, Math.floor(input.freezeCount ?? 0));
  const lastActive = input.lastActive;
  const now = input.now ?? new Date();
  const tz = input.timezone;
  const todayStr = localDayString(now, tz);
  const lastStr = lastActive ? localDayString(lastActive, tz) : null;

  // No previous activity → first-ever streak day.
  if (!lastStr) {
    const newStreak = 1;
    return {
      newStreak,
      newMaxStreak: Math.max(prevMaxStreak, newStreak),
      newLastActive: now,
      previousStreak: 0,
      extended: true,
      broke: false,
      freezesConsumed: 0,
      freezePreserved: false,
      isMilestone: isStreakMilestone(newStreak),
    };
  }

  const diff = daysBetween(lastStr, todayStr);

  // diff < 0: lastActive is in the future (clock skew, DST edge, or corrupt
  // data). Treat today as the active day without decrementing — preserve the
  // streak count but correct newLastActive to `now` so the corrupt state heals
  // on the next legitimate activity. Idempotent for the rest of today.
  // diff === 0: already active today → idempotent, no change.
  if (diff <= 0 && prevStreak === 0) {
    // Active today but the streak was never started. The quiz-save paths
    // create the progress row with streak 0 and lastActive = today, so every
    // later activity that day used to be read as "same day, nothing to do"
    // and the streak stayed at 0. Activity today always means a streak of 1.
    return {
      newStreak: 1,
      newMaxStreak: Math.max(prevMaxStreak, 1),
      newLastActive: now,
      previousStreak: 0,
      extended: true,
      broke: false,
      freezesConsumed: 0,
      freezePreserved: false,
      isMilestone: isStreakMilestone(1),
    };
  }

  if (diff <= 0) {
    return {
      newStreak: prevStreak,
      newMaxStreak: prevMaxStreak,
      newLastActive: diff < 0 ? now : lastActive!,
      previousStreak: prevStreak,
      extended: false,
      broke: false,
      freezesConsumed: 0,
      freezePreserved: false,
      isMilestone: false,
    };
  }

  // Active yesterday → extend by 1.
  if (diff === 1) {
    const newStreak = prevStreak + 1;
    return {
      newStreak,
      newMaxStreak: Math.max(prevMaxStreak, newStreak),
      newLastActive: now,
      previousStreak: prevStreak,
      extended: true,
      broke: false,
      freezesConsumed: 0,
      freezePreserved: false,
      isMilestone: isStreakMilestone(newStreak),
    };
  }

  // diff >= 2: missed (diff - 1) days.
  const missedDays = diff - 1;

  // Freezes cover all missed days → streak preserved (frozen, not incremented).
  if (freezeCount >= missedDays) {
    return {
      newStreak: prevStreak,
      newMaxStreak: prevMaxStreak,
      newLastActive: now, // mark active today (the freeze + today's activity)
      previousStreak: prevStreak,
      extended: false,
      broke: false,
      freezesConsumed: missedDays,
      freezePreserved: true,
      isMilestone: false,
    };
  }

  // Not enough freezes → streak breaks, fresh start at 1.
  // Consume whatever freezes were available (they were used but insufficient).
  return {
    newStreak: 1,
    newMaxStreak: prevMaxStreak,
    newLastActive: now,
    previousStreak: prevStreak,
    extended: false,
    broke: true,
    freezesConsumed: Math.min(freezeCount, missedDays),
    freezePreserved: false,
    isMilestone: false,
  };
}
