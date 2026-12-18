/**
 * Streak milestones pay coins (3 / 7 / 14 / 30 / … days, config/xpEconomy.ts).
 * Called from every place the day streak advances; idempotent per milestone
 * per local day; never throws.
 */
import prisma from "@/config/db/prisma";
import logger from "@/utils/chalkLogger";
import { XP_ECONOMY } from "@/config/xpEconomy";
import { localDayString } from "@/utils/streakEngine";
import { awardXpSafe, XpAwardResult } from "@/services/xp/awardXp";
import { streakBonusPct } from "@/services/xp/xpMath";

export function streakMilestoneCoins(streak: number): number {
  return XP_ECONOMY.streakMilestoneCoins[Math.floor(streak)] ?? 0;
}

type MilestoneHook = (args: { userId: string; streak: number; coins: number; bonusPct: number; now: Date }) => void;
let onMilestonePaid: MilestoneHook | null = null;
export function setStreakMilestoneHook(fn: MilestoneHook | null): void {
  onMilestonePaid = fn;
}

export async function grantStreakMilestone(userId: string, newStreak: number, now: Date = new Date()): Promise<XpAwardResult | null> {
  const coins = streakMilestoneCoins(newStreak);
  if (coins <= 0) return null;
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { timezone: true } }).catch(() => null);
  const result = await awardXpSafe(
    {
      userId,
      source: "streak_milestone",
      sourceId: `milestone-${newStreak}-${localDayString(now, user?.timezone ?? null)}`,
      baseXp: 0,
      bonusCoins: coins,
      meta: { streak: newStreak },
    },
    { now, timezone: user?.timezone ?? null }
  );
  if (result?.awarded && onMilestonePaid) {
    try {
      onMilestonePaid({ userId, streak: newStreak, coins, bonusPct: streakBonusPct(newStreak), now });
    } catch {
      /* push never fails the reward */
    }
  }
  return result;
}

/** Fire-and-forget hook for the streak call sites. */
export function onStreakAdvanced(userId: string, advance: { extended?: boolean; newStreak: number } | null | undefined): void {
  if (!advance?.extended) return;
  void grantStreakMilestone(userId, advance.newStreak).catch((err) =>
    logger.warn("XP", `streak milestone reward failed: ${err instanceof Error ? err.message : String(err)}`)
  );
}
