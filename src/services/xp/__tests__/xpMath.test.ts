import { describe, expect, it } from "vitest";
import { XP_ECONOMY } from "@/config/xpEconomy";
import {
  accuracyFactor,
  applySoftCap,
  coinsForLevels,
  coinsForXp,
  comboBonus,
  computeAward,
  correctnessFromQuestions,
  firstNameOf,
  leagueWeekEnd,
  leagueWeekKey,
  leagueZones,
  nextUnlock,
  ordinal,
  outcomeForRank,
  previousWeekKey,
  rankMembers,
  streakBonusPct,
  unlocksBetween,
  weeksBetween,
  zoneForRank,
} from "@/services/xp/xpMath";
import { coinsForLevelUp, cumulativeXpForLevel, streakMultiplier } from "@/utils/xpLeveling";

describe("multipliers", () => {
  it("streak bonus: +5% a day, capped at +50%", () => {
    expect([0, 1, 4, 10, 11, 365].map(streakBonusPct)).toEqual([0, 5, 20, 50, 50, 50]);
    expect(streakBonusPct(-3)).toBe(0);
    // the legacy helper follows the same rule (it used to be 2% / cap 1.6)
    expect(streakMultiplier(4)).toBeCloseTo(1.2);
    expect(streakMultiplier(30)).toBe(1.5);
  });

  it("accuracy factor: neutral without a score, 0.5 at 0%, 1.25 at 100%", () => {
    expect(accuracyFactor()).toBe(1);
    expect(accuracyFactor(0)).toBe(0.5);
    expect(accuracyFactor(100)).toBe(1.25);
    expect(accuracyFactor(250)).toBe(1.25);
    expect(accuracyFactor(60)).toBeCloseTo(0.95);
  });
});

describe("combo", () => {
  it("pays from the 3rd correct answer in a row, growing, and resets on a miss", () => {
    expect(comboBonus([true, true])).toEqual({ bonus: 0, longestRun: 2 });
    expect(comboBonus([true, true, true])).toEqual({ bonus: 2, longestRun: 3 });
    expect(comboBonus([true, true, true, true, true])).toEqual({ bonus: 2 + 4 + 6, longestRun: 5 });
    expect(comboBonus([true, true, true, false, true, true, true])).toEqual({ bonus: 4, longestRun: 3 });
    expect(comboBonus(null)).toEqual({ bonus: 0, longestRun: 0 });
  });
  it("is capped per quiz", () => {
    expect(comboBonus(Array(40).fill(true)).bonus).toBe(XP_ECONOMY.combo.maxTotal);
  });
  it("reads correctness from the shapes the quiz paths store", () => {
    expect(correctnessFromQuestions([{ isCorrect: true }, { isCorrect: false }])).toEqual([true, false]);
    expect(correctnessFromQuestions([{ userAnswer: " A ", correctAnswer: "a" }, { selectedAnswer: "b", correctAnswer: "c" }])).toEqual([true, false]);
    expect(correctnessFromQuestions([{ question: "?" }])).toBeNull();
    expect(correctnessFromQuestions(undefined)).toBeNull();
  });
});

describe("daily soft cap", () => {
  const { fullUntil, halfUntil } = XP_ECONOMY.softCap;
  it("full value up to the first threshold, 50% to the second, 20% beyond", () => {
    expect(applySoftCap(100, 0)).toBe(100);
    expect(applySoftCap(100, fullUntil)).toBe(50);
    expect(applySoftCap(100, halfUntil)).toBe(20);
  });
  it("splits an award that crosses a threshold", () => {
    expect(applySoftCap(200, fullUntil - 100)).toBe(100 + 50);
    expect(applySoftCap(halfUntil + 100, 0)).toBe(fullUntil + (halfUntil - fullUntil) / 2 + 20);
  });
  it("never rounds a positive award down to nothing", () => {
    expect(applySoftCap(1, halfUntil + 5000)).toBe(1);
    expect(applySoftCap(0, 0)).toBe(0);
  });
});

describe("coins", () => {
  it("about one coin per 10 XP, at least one for any award", () => {
    expect([0, 1, 5, 10, 14, 15, 200].map(coinsForXp)).toEqual([0, 1, 1, 1, 1, 2, 20]);
  });
  it("pays every level crossed", () => {
    expect(coinsForLevels(1, 1)).toBe(0);
    expect(coinsForLevels(1, 3)).toBe(coinsForLevelUp(2) + coinsForLevelUp(3));
  });
});

describe("computeAward", () => {
  it("base × difficulty × accuracy, plus combo, × streak × first session × double XP", () => {
    const a = computeAward({
      baseXp: 100,
      difficulty: "hard",
      accuracy: 100,
      answers: [true, true, true],
      streakDays: 2,
      firstSession: true,
      doubleXpActive: false,
      totalXpBefore: 0,
    });
    // round(100 × 1.6 × 1.25) + 2 = 202; × 1.1 × 2 = 2.2 → 444
    expect(a.breakdown).toMatchObject({ base: 100, difficultyMultiplier: 1.6, accuracyFactor: 1.25, comboBonus: 2, streakBonusPct: 10, firstSessionMultiplier: 2, doubleXpMultiplier: 1, totalMultiplier: 2.2, beforeCap: 444, softCapReduction: 0, total: 444 });
    expect(a.xp).toBe(444);
    expect(a.coins.fromXp).toBe(44);
  });

  it("the multiplier stack is clamped", () => {
    const a = computeAward({ baseXp: 10, streakDays: 10, firstSession: true, doubleXpActive: true, totalXpBefore: 0 });
    expect(a.breakdown.totalMultiplier).toBe(XP_ECONOMY.maxTotalMultiplier); // 1.5 × 2 × 2 = 6 → 4
    expect(a.xp).toBe(40);
  });

  it("diminishing returns once the day's total passes the soft cap; lucky XP is added after it", () => {
    const a = computeAward({ baseXp: 200, rawEarnedToday: XP_ECONOMY.softCap.fullUntil, luckyXp: 30, totalXpBefore: 0 });
    expect(a.breakdown).toMatchObject({ beforeCap: 200, softCapReduction: 100, lucky: 30, total: 130 });
    expect(a.rawForCap).toBe(200);
  });

  it("flat sources skip multipliers, combo and the cap", () => {
    const a = computeAward({ baseXp: 25, flat: true, difficulty: "hard", accuracy: 100, answers: [true, true, true], streakDays: 10, firstSession: true, doubleXpActive: true, rawEarnedToday: 99999, totalXpBefore: 0 });
    expect(a.xp).toBe(25);
    expect(a.rawForCap).toBe(0);
    expect(a.breakdown).toMatchObject({ totalMultiplier: 1, comboBonus: 0, streakBonusPct: 0 });
  });

  it("level before/after, level-up coins and the unlock that level brings", () => {
    const before = cumulativeXpForLevel(3) - 5; // 5 XP short of level 3
    const a = computeAward({ baseXp: 10, flat: true, totalXpBefore: before });
    expect(a.level).toMatchObject({ before: 2, after: 3, leveledUp: true, levelsGained: 1, totalXp: before + 10, levelStartXp: cumulativeXpForLevel(3), xpIntoLevel: 5 });
    expect(a.coins).toEqual({ fromXp: 1, fromLevelUp: coinsForLevelUp(3), bonus: 0, total: 1 + coinsForLevelUp(3) });
    expect(a.unlocks.map((u) => u.key)).toEqual(["challenge_links"]);
  });

  it("a coins-only award (streak milestone) pays no XP", () => {
    const a = computeAward({ baseXp: 0, flat: true, bonusCoins: 50, totalXpBefore: 500 });
    expect(a.xp).toBe(0);
    expect(a.coins.total).toBe(50);
    expect(a.level.leveledUp).toBe(false);
  });

  it("garbage in never produces negative or NaN XP", () => {
    const a = computeAward({ baseXp: -50, accuracy: NaN, streakDays: -4, luckyXp: -3, totalXpBefore: -10 });
    expect(a.xp).toBe(0);
    expect(a.coins.total).toBe(0);
  });
});

describe("unlocks", () => {
  it("lists what a level range unlocks and what comes next", () => {
    expect(unlocksBetween(4, 10).map((u) => u.level)).toEqual([5, 8, 10]);
    expect(nextUnlock(5)?.level).toBe(8);
    expect(nextUnlock(999)).toBeNull();
  });
});

describe("league maths", () => {
  it("the week is Monday 00:00 UTC to the next Monday 00:00 UTC", () => {
    expect(leagueWeekKey(new Date("2026-12-18T10:00:00Z"))).toBe("2026-12-14"); // Friday
    expect(leagueWeekKey(new Date("2026-12-20T23:59:59Z"))).toBe("2026-12-14"); // Sunday night
    expect(leagueWeekKey(new Date("2026-12-21T00:00:00Z"))).toBe("2026-12-21"); // Monday
    expect(leagueWeekEnd(new Date("2026-12-18T10:00:00Z")).toISOString()).toBe("2026-12-21T00:00:00.000Z");
    expect(previousWeekKey("2026-12-21")).toBe("2026-12-14");
    expect(weeksBetween("2026-12-07", "2026-12-21")).toBe(2);
  });

  it("top 3 up, bottom 3 down in a full cohort; nothing below Bronze or above Diamond", () => {
    expect(leagueZones(20, 1)).toEqual({ promote: 3, relegate: 3 });
    expect(leagueZones(20, 0)).toEqual({ promote: 3, relegate: 0 });
    expect(leagueZones(20, 4)).toEqual({ promote: 0, relegate: 3 });
  });

  it("small cohorts shrink the zones so they never overlap", () => {
    expect(leagueZones(1, 1)).toEqual({ promote: 1, relegate: 0 });
    expect(leagueZones(4, 1)).toEqual({ promote: 1, relegate: 1 });
    expect(leagueZones(8, 1)).toEqual({ promote: 2, relegate: 2 });
    for (let size = 1; size <= 20; size++) {
      const z = leagueZones(size, 2);
      expect(z.promote + z.relegate).toBeLessThanOrEqual(size);
    }
  });

  it("ranks by weekly XP; the first to reach a total wins the tie", () => {
    const ranked = rankMembers([
      { userId: "a", weekXp: 50, lastXpAtMs: 300 },
      { userId: "b", weekXp: 90, lastXpAtMs: 100 },
      { userId: "c", weekXp: 50, lastXpAtMs: 200 },
    ]);
    expect(ranked.map((m) => [m.userId, m.rank])).toEqual([["b", 1], ["c", 2], ["a", 3]]);
  });

  it("zones and outcomes follow the rank", () => {
    expect(zoneForRank(3, 20, 1)).toBe("promotion");
    expect(zoneForRank(4, 20, 1)).toBe("safe");
    expect(zoneForRank(18, 20, 1)).toBe("relegation");
    expect(outcomeForRank(1, 20, 1, 400)).toEqual({ outcome: "promoted", newTier: 2 });
    expect(outcomeForRank(19, 20, 1, 5)).toEqual({ outcome: "relegated", newTier: 0 });
    expect(outcomeForRank(10, 20, 1, 100)).toEqual({ outcome: "stayed", newTier: 1 });
    expect(outcomeForRank(1, 20, 4, 900)).toEqual({ outcome: "stayed", newTier: 4 }); // Diamond
    expect(outcomeForRank(20, 20, 0, 1)).toEqual({ outcome: "stayed", newTier: 0 }); // Bronze
  });

  it("helpers: ordinals and first names only", () => {
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 103].map(ordinal)).toEqual(["1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "21st", "22nd", "103rd"]);
    expect(firstNameOf("Ada Lovelace")).toBe("Ada");
    expect(firstNameOf("  jean-luc picard ")).toBe("jean-luc");
    expect(firstNameOf("someone@example.com")).toBe("A learner");
    expect(firstNameOf("")).toBe("A learner");
    expect(firstNameOf(null)).toBe("A learner");
  });
});
