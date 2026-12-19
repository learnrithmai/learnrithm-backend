/**
 * XP economy maths — pure, no DB. All numbers come from config/xpEconomy.ts.
 */
import {
  LEAGUE_CONFIG,
  LEAGUE_TIERS,
  LEVEL_UNLOCKS,
  LevelUnlock,
  XP_ECONOMY,
} from "@/config/xpEconomy";
import { coinsForLevelUp, levelFromXp } from "@/utils/xpLeveling";

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const safeInt = (n: unknown) => (Number.isFinite(Number(n)) ? Math.max(0, Math.floor(Number(n))) : 0);

// ─── multipliers ─────────────────────────────────────────────────────────────

/** Streak bonus in whole percent: +5 per day, capped at +50. */
export function streakBonusPct(streakDays: number): number {
  const { perDayPct, maxPct } = XP_ECONOMY.streak;
  return Math.min(maxPct, safeInt(streakDays) * perDayPct);
}

export function streakBonusMultiplier(streakDays: number): number {
  return 1 + streakBonusPct(streakDays) / 100;
}

export function difficultyMultiplier(difficulty?: string | null): number {
  if (!difficulty) return XP_ECONOMY.defaultDifficulty;
  return XP_ECONOMY.difficulty[String(difficulty).toLowerCase()] ?? XP_ECONOMY.defaultDifficulty;
}

/** `accuracy` is 0–100. No accuracy given → 1 (neutral). */
export function accuracyFactor(accuracy?: number | null): number {
  if (accuracy === undefined || accuracy === null || !Number.isFinite(accuracy)) return 1;
  const { min, slope, max } = XP_ECONOMY.accuracy;
  return clamp(min + (clamp(accuracy, 0, 100) / 100) * slope, min, max);
}

// ─── combo ───────────────────────────────────────────────────────────────────

export interface ComboResult {
  bonus: number;
  longestRun: number;
}

/** Bonus for consecutive correct answers, in the order they were answered. */
export function comboBonus(answers?: Array<boolean | null | undefined> | null): ComboResult {
  if (!Array.isArray(answers) || answers.length === 0) return { bonus: 0, longestRun: 0 };
  const { startsAt, step, maxSteps, maxTotal } = XP_ECONOMY.combo;
  let run = 0;
  let longestRun = 0;
  let bonus = 0;
  for (const a of answers) {
    if (a === true) {
      run++;
      longestRun = Math.max(longestRun, run);
      if (run >= startsAt) bonus += step * Math.min(run - startsAt + 1, maxSteps);
    } else {
      run = 0;
    }
  }
  return { bonus: Math.min(bonus, maxTotal), longestRun };
}

/**
 * Correctness per question, in order, from the shapes the quiz paths store:
 * `isCorrect`, or `userAnswer` vs `correctAnswer`. Returns null when the array
 * carries neither (so no combo is invented).
 */
export function correctnessFromQuestions(questions: unknown): boolean[] | null {
  if (!Array.isArray(questions) || questions.length === 0) return null;
  const norm = (v: unknown) => String(v ?? "").trim().toLowerCase();
  const out: boolean[] = [];
  let known = 0;
  for (const q of questions as Array<Record<string, unknown>>) {
    if (q && typeof q.isCorrect === "boolean") {
      out.push(q.isCorrect);
      known++;
    } else if (q && q.correctAnswer !== undefined && q.correctAnswer !== null && (q.userAnswer !== undefined || q.selectedAnswer !== undefined)) {
      const given = q.userAnswer ?? q.selectedAnswer;
      out.push(given !== null && norm(given) !== "" && norm(given) === norm(q.correctAnswer));
      known++;
    } else {
      out.push(false);
    }
  }
  return known > 0 ? out : null;
}

// ─── daily soft cap ──────────────────────────────────────────────────────────

/**
 * Value of `amount` XP for a user who already earned `earnedToday` capped XP
 * today: 100% up to `fullUntil`, 50% up to `halfUntil`, 20% beyond. Thresholds
 * are on the uncapped (raw) running total, so the curve can't be gamed by
 * splitting one big award into small ones.
 */
export function applySoftCap(amount: number, rawEarnedToday: number): number {
  const amt = safeInt(amount);
  if (amt === 0) return 0;
  const { fullUntil, halfUntil, halfRate, tailRate } = XP_ECONOMY.softCap;
  let pos = safeInt(rawEarnedToday);
  let left = amt;
  let value = 0;
  const take = (limit: number, rate: number) => {
    if (left <= 0 || pos >= limit) return;
    const span = Math.min(left, limit - pos);
    value += span * rate;
    pos += span;
    left -= span;
  };
  take(fullUntil, 1);
  take(halfUntil, halfRate);
  if (left > 0) value += left * tailRate;
  return Math.max(1, Math.round(value));
}

// ─── coins ───────────────────────────────────────────────────────────────────

export function coinsForXp(xp: number): number {
  const x = safeInt(xp);
  if (x === 0) return 0;
  return Math.max(1, Math.round(x * XP_ECONOMY.coinsPerXp));
}

/** Coins for every level crossed going from `fromLevel` to `toLevel`. */
export function coinsForLevels(fromLevel: number, toLevel: number): number {
  let coins = 0;
  for (let l = fromLevel + 1; l <= toLevel; l++) coins += coinsForLevelUp(l);
  return coins;
}

// ─── level unlocks ───────────────────────────────────────────────────────────

export function unlocksUpTo(level: number): LevelUnlock[] {
  return LEVEL_UNLOCKS.filter((u) => u.level <= level);
}

export function unlocksBetween(fromLevel: number, toLevel: number): LevelUnlock[] {
  return LEVEL_UNLOCKS.filter((u) => u.level > fromLevel && u.level <= toLevel);
}

export function nextUnlock(level: number): LevelUnlock | null {
  return LEVEL_UNLOCKS.find((u) => u.level > level) ?? null;
}

export function unlockAtLevel(level: number): LevelUnlock | null {
  return LEVEL_UNLOCKS.find((u) => u.level === level) ?? null;
}

// ─── the award ───────────────────────────────────────────────────────────────

export interface ComputeAwardInput {
  baseXp: number;
  flat?: boolean;
  /** With `flat`: no multipliers, but the daily soft cap still applies. */
  softCapped?: boolean;
  difficulty?: string | null;
  /** 0–100. */
  accuracy?: number | null;
  answers?: Array<boolean | null | undefined> | null;
  streakDays?: number;
  /** The day's first-session 2× applies to this award. */
  firstSession?: boolean;
  doubleXpActive?: boolean;
  /** Raw (pre-cap) multiplied XP already earned today. */
  rawEarnedToday?: number;
  luckyXp?: number;
  /** Extra coins on top (streak milestones, placements). */
  bonusCoins?: number;
  totalXpBefore: number;
}

export interface XpBreakdown {
  base: number;
  difficultyMultiplier: number;
  accuracyFactor: number;
  comboBonus: number;
  comboLongestRun: number;
  streakDays: number;
  streakBonusPct: number;
  streakMultiplier: number;
  firstSessionMultiplier: number;
  doubleXpMultiplier: number;
  /** Product of the three, after the max-multiplier clamp. */
  totalMultiplier: number;
  /** XP after multipliers, before the daily soft cap. */
  beforeCap: number;
  /** XP taken off by the daily soft cap (0 when under it). */
  softCapReduction: number;
  lucky: number;
  total: number;
}

export interface CoinBreakdown {
  fromXp: number;
  fromLevelUp: number;
  bonus: number;
  total: number;
}

export interface LevelChange {
  before: number;
  after: number;
  leveledUp: boolean;
  levelsGained: number;
  totalXp: number;
  levelStartXp: number;
  nextLevelThreshold: number;
  xpIntoLevel: number;
  xpToNextLevel: number;
}

export interface ComputedAward {
  xp: number;
  /** Multiplied XP before the cap — what the day's running total grows by. */
  rawForCap: number;
  breakdown: XpBreakdown;
  coins: CoinBreakdown;
  level: LevelChange;
  unlocks: LevelUnlock[];
}

export function computeAward(i: ComputeAwardInput): ComputedAward {
  const base = safeInt(i.baseXp);
  const flat = i.flat === true;
  const streakDays = safeInt(i.streakDays);

  const diff = flat ? 1 : difficultyMultiplier(i.difficulty);
  const acc = flat ? 1 : accuracyFactor(i.accuracy);
  const combo = flat ? { bonus: 0, longestRun: 0 } : comboBonus(i.answers);
  const pre = Math.round(base * diff * acc) + combo.bonus;

  const streakMult = flat ? 1 : streakBonusMultiplier(streakDays);
  const firstMult = !flat && i.firstSession && pre > 0 ? XP_ECONOMY.firstSessionMultiplier : 1;
  const doubleMult = !flat && i.doubleXpActive ? XP_ECONOMY.doubleXpMultiplier : 1;
  const totalMultiplier = Math.min(XP_ECONOMY.maxTotalMultiplier, streakMult * firstMult * doubleMult);

  const beforeCap = Math.round(pre * totalMultiplier);
  const capOn = !flat || i.softCapped === true;
  const capped = capOn ? applySoftCap(beforeCap, safeInt(i.rawEarnedToday)) : beforeCap;
  const lucky = safeInt(i.luckyXp);
  const xp = capped + lucky;

  const before = levelFromXp(safeInt(i.totalXpBefore));
  const after = levelFromXp(safeInt(i.totalXpBefore) + xp);
  const fromLevelUp = coinsForLevels(before.level, after.level);
  const fromXp = coinsForXp(xp);
  const bonus = safeInt(i.bonusCoins);

  return {
    xp,
    rawForCap: capOn ? beforeCap : 0,
    breakdown: {
      base,
      difficultyMultiplier: diff,
      accuracyFactor: Math.round(acc * 1000) / 1000,
      comboBonus: combo.bonus,
      comboLongestRun: combo.longestRun,
      streakDays,
      streakBonusPct: flat ? 0 : streakBonusPct(streakDays),
      streakMultiplier: streakMult,
      firstSessionMultiplier: firstMult,
      doubleXpMultiplier: doubleMult,
      totalMultiplier: Math.round(totalMultiplier * 1000) / 1000,
      beforeCap,
      softCapReduction: Math.max(0, beforeCap - capped),
      lucky,
      total: xp,
    },
    coins: { fromXp, fromLevelUp, bonus, total: fromXp + fromLevelUp + bonus },
    level: {
      before: before.level,
      after: after.level,
      leveledUp: after.level > before.level,
      levelsGained: after.level - before.level,
      totalXp: safeInt(i.totalXpBefore) + xp,
      levelStartXp: after.currentLevelStartXp,
      nextLevelThreshold: after.nextLevelThreshold,
      xpIntoLevel: after.xpIntoLevel,
      xpToNextLevel: after.xpToNextLevel,
    },
    unlocks: unlocksBetween(before.level, after.level),
  };
}

// ─── league maths ────────────────────────────────────────────────────────────

const MS_DAY = 86_400_000;

/** Monday 00:00:00 UTC of the week containing `now`. */
export function leagueWeekStart(now: Date): Date {
  const day = now.getUTCDay(); // 0 = Sunday
  const back = day === 0 ? 6 : day - 1;
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - back));
}

/** Week id: the Monday's date, yyyy-MM-dd (UTC). */
export function leagueWeekKey(now: Date): string {
  return leagueWeekStart(now).toISOString().slice(0, 10);
}

export function leagueWeekEnd(now: Date): Date {
  return new Date(leagueWeekStart(now).getTime() + 7 * MS_DAY);
}

export function weekKeyToStart(weekKey: string): Date {
  return new Date(`${weekKey}T00:00:00Z`);
}

export function previousWeekKey(weekKey: string): string {
  return new Date(weekKeyToStart(weekKey).getTime() - 7 * MS_DAY).toISOString().slice(0, 10);
}

export function weeksBetween(fromKey: string, toKey: string): number {
  return Math.round((weekKeyToStart(toKey).getTime() - weekKeyToStart(fromKey).getTime()) / (7 * MS_DAY));
}

export function tierName(tier: number): string {
  return LEAGUE_TIERS[clamp(Math.floor(tier), 0, LEAGUE_TIERS.length - 1)];
}

export const MAX_TIER = LEAGUE_TIERS.length - 1;

/** How many places go up / down in a cohort of `size` at `tier`. Zones never overlap. */
export function leagueZones(size: number, tier: number): { promote: number; relegate: number } {
  const s = safeInt(size);
  let promote: number;
  let relegate: number;
  if (s >= LEAGUE_CONFIG.fullZonesFromSize) {
    promote = LEAGUE_CONFIG.promoteCount;
    relegate = LEAGUE_CONFIG.relegateCount;
  } else {
    promote = s === 0 ? 0 : Math.max(1, Math.floor(s / 3));
    relegate = Math.floor(s / 3);
  }
  if (tier >= MAX_TIER) promote = 0;
  if (tier <= 0) relegate = 0;
  return { promote, relegate };
}

export interface RankableMember {
  userId: string;
  weekXp: number;
  /** When the member reached their current total (earlier wins a tie). */
  lastXpAtMs?: number | null;
}

/** Rank by weekly XP, earlier-to-reach wins ties, userId as a stable last resort. */
export function rankMembers<T extends RankableMember>(members: T[]): Array<T & { rank: number }> {
  return [...members]
    .sort(
      (a, b) =>
        b.weekXp - a.weekXp ||
        (a.lastXpAtMs ?? 0) - (b.lastXpAtMs ?? 0) ||
        (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0)
    )
    .map((m, i) => ({ ...m, rank: i + 1 }));
}

export type LeagueZone = "promotion" | "safe" | "relegation";

export function zoneForRank(rank: number, size: number, tier: number, weekXp = 1): LeagueZone {
  const { promote, relegate } = leagueZones(size, tier);
  if (rank <= promote && weekXp > 0) return "promotion";
  if (relegate > 0 && rank > size - relegate) return "relegation";
  return "safe";
}

export type LeagueOutcome = "promoted" | "relegated" | "stayed";

export function outcomeForRank(rank: number, size: number, tier: number, weekXp: number): { outcome: LeagueOutcome; newTier: number } {
  const zone = zoneForRank(rank, size, tier, weekXp);
  if (zone === "promotion") return { outcome: "promoted", newTier: Math.min(MAX_TIER, tier + 1) };
  if (zone === "relegation") return { outcome: "relegated", newTier: Math.max(0, tier - 1) };
  return { outcome: "stayed", newTier: tier };
}

/** "1st", "2nd", "3rd", "4th", "11th", "22nd". */
export function ordinal(n: number): string {
  const v = Math.abs(Math.floor(n));
  const tens = v % 100;
  if (tens >= 11 && tens <= 13) return `${v}th`;
  switch (v % 10) {
    case 1:
      return `${v}st`;
    case 2:
      return `${v}nd`;
    case 3:
      return `${v}rd`;
    default:
      return `${v}th`;
  }
}

/** First name only — never a surname, never an email. */
export function firstNameOf(name: unknown): string {
  const raw = String(name ?? "").trim();
  if (!raw || raw.includes("@")) return "A learner";
  const first = raw.split(/\s+/)[0].replace(/[^\p{L}\p{M}'’-]/gu, "");
  if (!first) return "A learner";
  return first.length > 20 ? first.slice(0, 20) : first;
}
