/**
 * Extra fields for GET /user/progress (additive — existing fields are untouched).
 */
import prisma from "@/config/db/prisma";
import { LEVEL_UNLOCKS, LevelUnlock, SHOP_CONFIG, XP_ECONOMY } from "@/config/xpEconomy";
import { levelFromXp } from "@/utils/xpLeveling";
import { localDayString } from "@/utils/streakEngine";
import { activeDoubleXpUntil, getDailyState } from "@/services/xp/awardXp";
import { getLeagueSummary, LeagueSummary } from "@/services/xp/leagues";
import { activeProPass, holdsActiveXpProPass } from "@/services/xp/proPass";
import { nextUnlock, streakBonusPct, unlocksUpTo } from "@/services/xp/xpMath";

export interface EconomySummary {
  level: number;
  levelStartXp: number;
  nextLevelThreshold: number;
  xpIntoLevel: number;
  xpToNextLevel: number;
  levelProgressPct: number;
  coins: number;
  streakBonusPct: number;
  /** +5% per streak day up to this. */
  streakBonusMaxPct: number;
  doubleXpToday: { available: boolean; multiplier: number; usedAt: string | null; localDate: string };
  dailyXp: { earned: number; fullValueUntil: number; halfValueUntil: number };
  activePowerUps: Array<{ id: "double_xp_30"; multiplier: number; endsAt: string; secondsLeft: number }>;
  proPass: null | { endsAt: string; secondsLeft: number };
  weeklyXp: number;
  league: LeagueSummary;
  unlocks: { unlocked: LevelUnlock[]; next: LevelUnlock | null; all: LevelUnlock[] };
}

export async function buildEconomySummary(
  userId: string,
  progress: { currentXp?: unknown; coins?: unknown; currentStreak?: unknown } | null,
  now: Date = new Date()
): Promise<EconomySummary> {
  const totalXp = Number(progress?.currentXp ?? 0);
  const info = levelFromXp(totalXp);
  const streak = Number(progress?.currentStreak ?? 0);
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { timezone: true } }).catch(() => null);
  const tz = user?.timezone ?? null;
  const [daily, doubleUntil, pass, passLive, league] = await Promise.all([
    getDailyState(userId, tz, now),
    activeDoubleXpUntil(userId, now),
    activeProPass(userId, now),
    holdsActiveXpProPass(userId, now),
    getLeagueSummary(userId, now).catch(
      (): LeagueSummary => ({ weekKey: "", joined: false, tier: 0, tierName: "Bronze", rank: null, size: null, weekXp: 0, zone: null, secondsLeft: 0 })
    ),
  ]);
  const left = (ms: number) => Math.max(0, Math.floor((ms - now.getTime()) / 1000));
  return {
    level: info.level,
    levelStartXp: info.currentLevelStartXp,
    nextLevelThreshold: info.nextLevelThreshold,
    xpIntoLevel: info.xpIntoLevel,
    xpToNextLevel: info.xpToNextLevel,
    levelProgressPct: Math.round(info.progressPct * 10) / 10,
    coins: Number(progress?.coins ?? 0),
    streakBonusPct: streakBonusPct(streak),
    streakBonusMaxPct: XP_ECONOMY.streak.maxPct,
    doubleXpToday: {
      available: !daily?.firstSessionAtMs,
      multiplier: XP_ECONOMY.firstSessionMultiplier,
      usedAt: daily?.firstSessionAtMs ? new Date(daily.firstSessionAtMs).toISOString() : null,
      localDate: localDayString(now, tz),
    },
    dailyXp: { earned: Number(daily?.xp ?? 0), fullValueUntil: XP_ECONOMY.softCap.fullUntil, halfValueUntil: XP_ECONOMY.softCap.halfUntil },
    activePowerUps: doubleUntil
      ? [{ id: "double_xp_30", multiplier: XP_ECONOMY.doubleXpMultiplier, endsAt: doubleUntil.toISOString(), secondsLeft: left(doubleUntil.getTime()) }]
      : [],
    proPass: pass && passLive ? { endsAt: new Date(pass.endAtMs).toISOString(), secondsLeft: left(pass.endAtMs) } : null,
    weeklyXp: league.weekXp,
    league,
    unlocks: { unlocked: unlocksUpTo(info.level), next: nextUnlock(info.level), all: LEVEL_UNLOCKS },
  };
}

export const PRO_PASS_PRICE = SHOP_CONFIG.items.pro_pass_24h.price;
