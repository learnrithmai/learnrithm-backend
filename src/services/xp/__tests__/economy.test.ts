/**
 * awardXp, the coin shop, the 24-hour Pro pass and weekly leagues against an
 * in-memory Prisma + Mongo. Formula maths is real (config/xpEconomy.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ prisma: {} as Record<string, any> }));
vi.mock("@/config/db/prisma", () => ({
  default: new Proxy({}, { get: (_t, k: string) => h.prisma[k] }),
  prisma: new Proxy({}, { get: (_t, k: string) => h.prisma[k] }),
}));
vi.mock("@/utils/chalkLogger", () => ({
  default: { info: vi.fn(), success: vi.fn(), warning: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("@/services/oneSignalService", () => ({ notifyLimitApproaching: vi.fn().mockResolvedValue(undefined), notifyLimitReached: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/services/expoNotificationService", () => ({ sendExpoNotificationToUsers: vi.fn().mockResolvedValue(undefined) }));

import { COIN_EARN_SOURCE, COIN_SPEND_SOURCE, DOUBLE_XP_POWER_UP_ID, LEAGUE_CONFIG, SHOP_CONFIG, XP_ECONOMY, XP_PRO_PASS_PLAN } from "@/config/xpEconomy";
import { FREE_TIER_LIMITS } from "@/config/freeTierLimits";
import { awardStudySessionXp, awardXp, setAfterAwardHook } from "@/services/xp/awardXp";
import { __setXpRunCommandForTests, XP_COLLECTIONS } from "@/services/xp/xpStore";
import { getShop, purchaseItem, ShopError } from "@/services/xp/shop";
import { expireProPasses, grantProPass } from "@/services/xp/proPass";
import { ensureLeagueMembership, finalizeLeagueWeek, getLeagueView, membersPassed, positionOf, recordLeagueXp, toStandings } from "@/services/xp/leagues";
import { grantStreakMilestone } from "@/services/xp/streakRewards";
import { applyUserEntitlement, getUnifiedSubscriptionStatus } from "@/utils/paymentUtils";
import { canGenerateCourse, getEffectiveFreeTierLimits, incrementCourseCount } from "@/utils/usageUtils";
import { runExpirySweep } from "@/jobs/expirySweep";
import { createFakeMongo } from "./fakeMongo";
import { createFakePrisma } from "./fakePrisma";

const NOW = new Date("2026-12-16T12:00:00Z"); // Wednesday
let mongo: ReturnType<typeof createFakeMongo>;

function addUser(id: string, over: Record<string, unknown> = {}, progress: Record<string, unknown> = {}) {
  h.prisma.user.rows.push({
    id, email: `${id}@example.com`, name: `${id.toUpperCase()} Surname`, timezone: "UTC", isPro: false, plan: "free",
    subscriptionStatus: null, subscriptionPlan: null, subscriptionExpiresAt: null, subscriptionPurchasedAt: null,
    revenuecatEntitlements: [], coursesGeneratedCount: 0, quizQuestionsGeneratedCount: 0, ...over,
  });
  h.prisma.userProgress.rows.push({ id: `p-${id}`, userId: id, currentXp: 0, coins: 0, currentStreak: 0, currentLevel: 1, nextLevelThreshold: 40, streakFreezeCount: 0, maxStreak: 0, ...progress });
}
const progressOf = (id: string) => h.prisma.userProgress.rows.find((r: any) => r.userId === id);
const userOf = (id: string) => h.prisma.user.rows.find((r: any) => r.id === id);
const ledger = (id: string) => h.prisma.xpEvent.rows.filter((r: any) => r.userId === id);

afterEach(() => vi.useRealTimers());
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  h.prisma = createFakePrisma();
  mongo = createFakeMongo();
  __setXpRunCommandForTests(mongo.run);
  setAfterAwardHook(null);
});

// ─── awardXp ─────────────────────────────────────────────────────────────────

describe("awardXp", () => {
  it("pays XP and coins, and writes one XP row and one coin row with their units", async () => {
    addUser("u1", {}, { currentStreak: 2 });
    const r = await awardXp({ userId: "u1", source: "quiz", sourceId: "qr1", baseXp: 100, luckyXp: 20 }, { now: NOW });
    // 100 × 1.10 streak × 2 first session = 220, + 20 lucky
    expect(r).toMatchObject({ awarded: true, skipped: false, xp: 240, coins: 24 + r.coinsBreakdown.fromLevelUp, firstSessionUsed: true });
    expect(r.breakdown).toMatchObject({ base: 100, streakBonusPct: 10, firstSessionMultiplier: 2, lucky: 20, total: 240 });
    expect(r.level).toMatchObject({ before: 1, totalXp: 240, leveledUp: true });
    expect(progressOf("u1")).toMatchObject({ currentXp: 240, coins: r.coins, currentLevel: r.level.after });

    const rows = ledger("u1");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ source: "quiz", sourceId: "qr1", amount: 240, balanceAfter: 240 });
    expect(rows[0].metadata).toMatchObject({ unit: "xp", economySource: "quiz" });
    expect(rows[1]).toMatchObject({ source: COIN_EARN_SOURCE, sourceId: "quiz:qr1", amount: r.coins, balanceAfter: r.coins });
    expect(rows[1].metadata).toMatchObject({ unit: "coins" });
  });

  it("is idempotent per source + sourceId", async () => {
    addUser("u1");
    await awardXp({ userId: "u1", source: "quiz", sourceId: "qr1", baseXp: 50 }, { now: NOW });
    const again = await awardXp({ userId: "u1", source: "quiz", sourceId: "qr1", baseXp: 50 }, { now: NOW });
    expect(again).toMatchObject({ awarded: false, skipped: true, xp: 0, coins: 0 });
    expect(progressOf("u1").currentXp).toBe(100);
    expect(ledger("u1")).toHaveLength(2);
  });

  it("the first-session 2× is used once per local day, by the first learning award only", async () => {
    addUser("u1");
    const login = await awardXp({ userId: "u1", source: "daily_task", sourceId: "daily_login-2026-12-16", baseXp: 10 }, { now: NOW });
    expect(login).toMatchObject({ xp: 10, firstSessionUsed: false }); // flat: no 2×, doesn't use it up
    const first = await awardXp({ userId: "u1", source: "lesson", sourceId: "l1", baseXp: 40 }, { now: NOW });
    const second = await awardXp({ userId: "u1", source: "quiz", sourceId: "q2", baseXp: 40 }, { now: NOW });
    expect([first.xp, first.firstSessionUsed]).toEqual([80, true]);
    expect([second.xp, second.firstSessionUsed]).toEqual([40, false]);
    // next local day: available again
    const tomorrow = await awardXp({ userId: "u1", source: "quiz", sourceId: "q3", baseXp: 40 }, { now: new Date(NOW.getTime() + 86_400_000) });
    expect(tomorrow.firstSessionUsed).toBe(true);
  });

  it("the local day follows the user's time zone", async () => {
    addUser("u1", { timezone: "Asia/Tokyo" });
    // 14:30 UTC = 23:30 in Tokyo; 15:30 UTC = 00:30 the next day there
    const late = await awardXp({ userId: "u1", source: "quiz", sourceId: "a", baseXp: 10 }, { now: new Date("2026-12-16T14:30:00Z") });
    const afterMidnight = await awardXp({ userId: "u1", source: "quiz", sourceId: "b", baseXp: 10 }, { now: new Date("2026-12-16T15:30:00Z") });
    expect([late.firstSessionUsed, afterMidnight.firstSessionUsed]).toEqual([true, true]);
  });

  it("an active double-XP power-up doubles learning awards", async () => {
    addUser("u1");
    await awardXp({ userId: "u1", source: "quiz", sourceId: "warmup", baseXp: 10 }, { now: NOW }); // uses the first-session 2×
    h.prisma.userPowerUp.rows.push({ userId: "u1", powerUpId: DOUBLE_XP_POWER_UP_ID, expiresAt: new Date(NOW.getTime() + 60_000) });
    const r = await awardXp({ userId: "u1", source: "quiz", sourceId: "q", baseXp: 50 }, { now: NOW });
    expect(r.breakdown).toMatchObject({ doubleXpMultiplier: 2, firstSessionMultiplier: 1 });
    expect(r.xp).toBe(100);
    // expired → no effect
    const later = await awardXp({ userId: "u1", source: "quiz", sourceId: "q2", baseXp: 50 }, { now: new Date(NOW.getTime() + 120_000) });
    expect(later.xp).toBe(50);
  });

  it("diminishing returns after the daily soft cap", async () => {
    addUser("u1");
    const { fullUntil } = XP_ECONOMY.softCap;
    const big = await awardXp({ userId: "u1", source: "quiz", sourceId: "big", baseXp: fullUntil / 2 }, { now: NOW }); // ×2 first session → fullUntil
    expect(big.xp).toBe(fullUntil);
    const next = await awardXp({ userId: "u1", source: "quiz", sourceId: "next", baseXp: 100 }, { now: NOW });
    expect(next.breakdown).toMatchObject({ beforeCap: 100, softCapReduction: 50 });
    expect(next.xp).toBe(50);
  });

  it("study sessions use the same function and the same key as before", async () => {
    addUser("u1", {}, { currentStreak: 4 });
    const r = await awardStudySessionXp({ userId: "u1", sessionId: "sess-1", baseXp: 45, now: NOW });
    expect(r.xp).toBe(108); // 45 × 1.2 × 2
    expect(ledger("u1")[0]).toMatchObject({ source: "study_session", sourceId: "sess-1" });
    expect((await awardStudySessionXp({ userId: "u1", sessionId: "sess-1", baseXp: 45, now: NOW })).skipped).toBe(true);
  });

  it("a streak milestone pays coins once, with no XP row", async () => {
    addUser("u1", {}, { currentStreak: 7 });
    const r = await grantStreakMilestone("u1", 7, NOW);
    expect(r).toMatchObject({ awarded: true, xp: 0, coins: XP_ECONOMY.streakMilestoneCoins[7] });
    expect(await grantStreakMilestone("u1", 7, NOW)).toMatchObject({ skipped: true });
    expect(await grantStreakMilestone("u1", 8, NOW)).toBeNull();
    expect(progressOf("u1").coins).toBe(50);
    expect(ledger("u1").map((e: any) => e.source)).toEqual([COIN_EARN_SOURCE]);
  });

  it("rides in the caller's transaction and writes its extra progress fields in the same update", async () => {
    addUser("u1");
    const tx = h.prisma;
    const spy = vi.spyOn(tx.userProgress, "update");
    await awardXp({ userId: "u1", source: "quiz", sourceId: "q", baseXp: 10 }, { tx, now: NOW, extraProgressData: { totalQuizzesTaken: BigInt(3) } });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(progressOf("u1")).toMatchObject({ totalQuizzesTaken: 3, currentXp: 20 });
  });
});

// ─── shop ────────────────────────────────────────────────────────────────────

describe("shop", () => {
  it("lists every item with price, affordability and limits", async () => {
    addUser("u1", {}, { coins: 130, currentStreak: 5 });
    const shop = await getShop("u1", NOW);
    expect(shop.coins).toBe(130);
    expect(shop.items.map((i) => i.id)).toEqual(Object.keys(SHOP_CONFIG.items));
    const by = Object.fromEntries(shop.items.map((i) => [i.id, i]));
    expect(by.streak_freeze).toMatchObject({ price: 100, canAfford: true, available: true, limit: { per: "week", max: 2, used: 0, remaining: 2 } });
    expect(by.double_xp_30).toMatchObject({ canAfford: false, available: false, unavailableReason: "INSUFFICIENT_COINS", coinsShort: 20 });
    expect(by.streak_restore).toMatchObject({ unavailableReason: "NOTHING_TO_RESTORE" });
    expect(by.pro_pass_24h).toMatchObject({ price: 1000, limit: { per: "rolling_7_days", max: 1, remaining: 1 } });
  });

  it("debits coins, applies the effect and records a coin_spend row", async () => {
    addUser("u1", {}, { coins: 250 });
    const res = await purchaseItem("u1", "streak_freeze", "key-00000001", NOW);
    expect(res).toMatchObject({ itemId: "streak_freeze", price: 100, coins: 150, replayed: false, effect: { streakFreezeCount: 1 } });
    expect(progressOf("u1")).toMatchObject({ coins: 150, streakFreezeCount: 1 });
    const row = ledger("u1")[0];
    expect(row).toMatchObject({ source: COIN_SPEND_SOURCE, amount: -100, balanceAfter: 150 });
    expect(row.metadata).toMatchObject({ unit: "coins", itemId: "streak_freeze" });
  });

  it("replays the same idempotency key without charging twice", async () => {
    addUser("u1", {}, { coins: 250 });
    await purchaseItem("u1", "streak_freeze", "key-00000001", NOW);
    const again = await purchaseItem("u1", "streak_freeze", "key-00000001", NOW);
    expect(again).toMatchObject({ replayed: true, coins: 150 });
    expect(progressOf("u1")).toMatchObject({ coins: 150, streakFreezeCount: 1 });
  });

  it("the balance cannot go negative when purchases race", async () => {
    addUser("u1", {}, { coins: 150 });
    const results = await Promise.allSettled([
      purchaseItem("u1", "double_xp_30", "race-0000001", NOW),
      purchaseItem("u1", "double_xp_30", "race-0000002", NOW),
      purchaseItem("u1", "double_xp_30", "race-0000003", NOW),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const r of results.filter((x): x is PromiseRejectedResult => x.status === "rejected")) {
      expect(r.reason).toBeInstanceOf(ShopError);
      expect(r.reason.code).toBe("INSUFFICIENT_COINS");
    }
    expect(progressOf("u1").coins).toBe(0);
  });

  it("refunds the coins when the item can do nothing", async () => {
    addUser("u1", {}, { coins: 500 });
    await expect(purchaseItem("u1", "streak_restore", "key-restore-1", NOW)).rejects.toMatchObject({ code: "NOTHING_TO_RESTORE" });
    expect(progressOf("u1").coins).toBe(500);
    expect(ledger("u1")).toHaveLength(0);
  });

  it("enforces the weekly purchase limit and resets it with the league week", async () => {
    addUser("u1", {}, { coins: 5000, streakBrokenAt: null });
    await purchaseItem("u1", "extra_course", "c-00000001", NOW);
    await purchaseItem("u1", "extra_course", "c-00000002", NOW);
    await expect(purchaseItem("u1", "extra_course", "c-00000003", NOW)).rejects.toMatchObject({ code: "WEEKLY_LIMIT" });
    expect(progressOf("u1").coins).toBe(5000 - 2 * SHOP_CONFIG.items.extra_course.price);
    const nextWeek = new Date(NOW.getTime() + 7 * 86_400_000);
    await expect(purchaseItem("u1", "extra_course", "c-00000004", nextWeek)).resolves.toMatchObject({ replayed: false });
  });

  it("double XP bought twice extends the same window", async () => {
    addUser("u1", {}, { coins: 400 });
    await purchaseItem("u1", "double_xp_30", "dx-0000001", NOW);
    await purchaseItem("u1", "double_xp_30", "dx-0000002", NOW);
    expect(h.prisma.userPowerUp.rows).toHaveLength(1);
    expect(h.prisma.userPowerUp.rows[0].expiresAt.getTime()).toBe(NOW.getTime() + 60 * 60_000);
  });

  it("an extra course / extra questions really raise the enforced free limit", async () => {
    addUser("u1", { coursesGeneratedCount: FREE_TIER_LIMITS.maxCourses }, { coins: 1000 });
    expect(await canGenerateCourse("u1")).toMatchObject({ canGenerate: false });
    await purchaseItem("u1", "extra_course", "c-00000001", NOW);
    await purchaseItem("u1", "extra_quiz_questions", "q-00000001", NOW);
    expect(await getEffectiveFreeTierLimits("u1")).toEqual({
      maxCourses: FREE_TIER_LIMITS.maxCourses + 1,
      maxQuizQuestions: FREE_TIER_LIMITS.maxQuizQuestions + 25,
      bonusCourses: 1,
      bonusQuizQuestions: 25,
    });
    expect(await canGenerateCourse("u1")).toMatchObject({ canGenerate: true, remainingQuota: 1 });
    await incrementCourseCount("u1");
    expect(userOf("u1").coursesGeneratedCount).toBe(FREE_TIER_LIMITS.maxCourses + 1);
    await incrementCourseCount("u1"); // at the raised cap: no further increment
    expect(userOf("u1").coursesGeneratedCount).toBe(FREE_TIER_LIMITS.maxCourses + 1);
    expect(await canGenerateCourse("u1")).toMatchObject({ canGenerate: false });
  });

  it("free-only items are refused for Pro users, with nothing charged", async () => {
    addUser("u1", { isPro: true, plan: "charged_yearly", subscriptionPlan: "prod_y", subscriptionExpiresAt: new Date("2027-06-01T00:00:00Z") }, { coins: 5000 });
    await expect(purchaseItem("u1", "extra_course", "c-00000001", NOW)).rejects.toMatchObject({ code: "ALREADY_PRO" });
    await expect(purchaseItem("u1", "pro_pass_24h", "p-00000001", NOW)).rejects.toMatchObject({ code: "ALREADY_PRO" });
    expect(progressOf("u1").coins).toBe(5000);
  });
});

// ─── Pro pass ────────────────────────────────────────────────────────────────

describe("24-hour Pro pass", () => {
  const endOfPass = new Date(NOW.getTime() + 24 * 3_600_000);

  it("gives Pro for 24 hours under its own plan label", async () => {
    addUser("u1", {}, { coins: 1200 });
    const res = await purchaseItem("u1", "pro_pass_24h", "p-00000001", NOW);
    expect(res).toMatchObject({ coins: 200, effect: { proPass: { endsAt: endOfPass.toISOString(), secondsLeft: 86_400 } } });
    expect(userOf("u1")).toMatchObject({ isPro: true, plan: XP_PRO_PASS_PLAN, subscriptionPlan: XP_PRO_PASS_PLAN, subscriptionStatus: "active", subscriptionExpiresAt: endOfPass });
    // the purchase timestamp of any earlier real subscription is not touched
    expect(userOf("u1").subscriptionPurchasedAt).toBeNull();
    expect((await getUnifiedSubscriptionStatus(userOf("u1"))).isPro).toBe(true);
    expect(await canGenerateCourse("u1")).toEqual({ canGenerate: true });
  });

  it("one pass per rolling 7 days", async () => {
    addUser("u1", {}, { coins: 5000 });
    await purchaseItem("u1", "pro_pass_24h", "p-00000001", NOW);
    await expireProPasses(new Date(endOfPass.getTime() + 60_000));
    const day6 = new Date(NOW.getTime() + 6 * 86_400_000);
    await expect(purchaseItem("u1", "pro_pass_24h", "p-00000002", day6)).rejects.toMatchObject({ code: "WEEKLY_LIMIT" });
    expect(progressOf("u1").coins).toBe(4000); // refunded
    const shop = await getShop("u1", day6);
    expect(shop.items.find((i) => i.id === "pro_pass_24h")).toMatchObject({ available: false, unavailableReason: "WEEKLY_LIMIT", limit: { remaining: 0 } });
    const day8 = new Date(NOW.getTime() + 8 * 86_400_000);
    await expect(purchaseItem("u1", "pro_pass_24h", "p-00000003", day8)).resolves.toMatchObject({ replayed: false });
  });

  it("expires on its own: the 15-minute revoke restores free, and only while the label is still the pass", async () => {
    addUser("u1", { subscriptionPlan: "old_monthly", subscriptionExpiresAt: new Date("2026-01-01T00:00:00Z") }, { coins: 1000 });
    await grantProPass("u1", NOW);
    expect(await expireProPasses(new Date(endOfPass.getTime() - 60_000))).toEqual([]); // not yet
    const ended = await expireProPasses(new Date(endOfPass.getTime() + 60_000));
    expect(ended).toHaveLength(1);
    expect(ended[0].revoked).toBe(true);
    expect(userOf("u1")).toMatchObject({ isPro: false, plan: "free", subscriptionStatus: "expired", subscriptionPlan: "old_monthly" });
    expect(await expireProPasses(new Date(endOfPass.getTime() + 120_000))).toEqual([]); // once
  });

  it("the existing daily expiry sweep also ends it (the label is not a protected grant)", async () => {
    addUser("u1");
    await grantProPass("u1", NOW);
    vi.setSystemTime(new Date(endOfPass.getTime() + 3_600_000)); // the sweep runs on the real clock
    const res = await runExpirySweep(new Date());
    expect(res).toMatchObject({ revoked: 1, skipped: 0 });
    expect(userOf("u1")).toMatchObject({ isPro: false, plan: "free" });
    expect(XP_PRO_PASS_PLAN).not.toMatch(/lifetime|promo/i);
  });

  it("a real subscription bought during the pass is left exactly as the provider wrote it", async () => {
    addUser("u1");
    await grantProPass("u1", NOW);
    const paidUntil = new Date("2027-12-16T00:00:00Z");
    await applyUserEntitlement("u1", { isPro: true, plan: "charged_yearly", productId: "prod_y", expiresAt: paidUntil, purchasedAt: NOW });
    const ended = await expireProPasses(new Date(endOfPass.getTime() + 60_000));
    expect(ended[0].revoked).toBe(false);
    expect(userOf("u1")).toMatchObject({ isPro: true, plan: "charged_yearly", subscriptionPlan: "prod_y", subscriptionExpiresAt: paidUntil });
  });

  it("never overwrites paid state, even if the purchase lands between the check and the write", async () => {
    const paidUntil = new Date("2027-06-01T00:00:00Z");
    addUser("u1");
    const realUpdateMany = h.prisma.user.updateMany;
    h.prisma.user.updateMany = async (args: any) => {
      // a webhook grants a real plan just before the pass write
      Object.assign(userOf("u1"), { isPro: true, plan: "charged_yearly", subscriptionPlan: "prod_y", subscriptionExpiresAt: paidUntil });
      return realUpdateMany(args);
    };
    expect(await grantProPass("u1", NOW)).toEqual({ ok: false, code: "ALREADY_PRO" });
    expect(userOf("u1")).toMatchObject({ plan: "charged_yearly", subscriptionPlan: "prod_y", subscriptionExpiresAt: paidUntil });
    // and the 7-day claim was released, so they are not locked out later
    expect(mongo.col(XP_COLLECTIONS.limits).get("u1:pro_pass_24h:rolling")?.lastAtMs).toBe(0);
  });

  it("is refused for lifetime grants and for active web subscriptions", async () => {
    addUser("life", { isPro: true, plan: "rc_promo_pro_lifetime", subscriptionPlan: "rc_promo_pro_lifetime", subscriptionExpiresAt: null });
    expect(await grantProPass("life", NOW)).toMatchObject({ ok: false, code: "ALREADY_PRO" });
    expect(userOf("life")).toMatchObject({ plan: "rc_promo_pro_lifetime", subscriptionExpiresAt: null });
  });

  it("a stale downgrade from a payment provider does not end a running pass", async () => {
    addUser("u1");
    await grantProPass("u1", NOW);
    await applyUserEntitlement("u1", { isPro: false, plan: "free", status: "canceled" });
    expect(userOf("u1")).toMatchObject({ isPro: true, subscriptionPlan: XP_PRO_PASS_PLAN });
    // once the pass is over, downgrades write normally again
    h.prisma.user.rows[0].subscriptionExpiresAt = new Date(NOW.getTime() - 1000);
    await applyUserEntitlement("u1", { isPro: false, plan: "free", status: "expired" });
    expect(userOf("u1")).toMatchObject({ isPro: false, plan: "free" });
  });
});

// ─── leagues ─────────────────────────────────────────────────────────────────

describe("weekly leagues", () => {
  const WEEK = "2026-12-14";
  const NEXT_MONDAY = new Date("2026-12-21T00:10:00Z");

  it("places a user on their first XP of the week, first name only", async () => {
    addUser("u1", { name: "Ada Lovelace" });
    const r = await awardXp({ userId: "u1", source: "quiz", sourceId: "q", baseXp: 30 }, { now: NOW });
    expect(r.league).toEqual({ tier: 0, rank: 1, rankBefore: null, size: 1, weekXp: 60 });
    const view = await getLeagueView("u1", NOW);
    expect(view).toMatchObject({ joined: true, tier: { index: 0, name: "Bronze", next: "Silver", previous: null }, week: { key: WEEK, endsAt: "2026-12-21T00:00:00.000Z", timezone: "UTC" } });
    expect(view.week.secondsLeft).toBe(4.5 * 86_400);
    expect(view.cohort!.standings).toEqual([{ rank: 1, firstName: "Ada", weekXp: 60, isMe: true, zone: "promotion" }]);
    expect(JSON.stringify(view)).not.toContain("Lovelace");
  });

  it("a user who has earned nothing this week is not placed by reading", async () => {
    addUser("u1");
    const view = await getLeagueView("u1", NOW);
    expect(view).toMatchObject({ joined: false, cohort: null, me: null, lastWeek: null });
    expect(mongo.col(XP_COLLECTIONS.leagueMembers).size).toBe(0);
  });

  it("fills a cohort to 20 before opening the next one", async () => {
    for (let i = 0; i < LEAGUE_CONFIG.cohortSize + 2; i++) {
      addUser(`u${i}`);
      await ensureLeagueMembership(`u${i}`, NOW);
    }
    const sizes = [...mongo.col(XP_COLLECTIONS.leagueCohorts).values()].map((c) => c.size).sort((a, b) => b - a);
    expect(sizes).toEqual([20, 2]);
    // placing the same user again changes nothing
    await ensureLeagueMembership("u0", NOW);
    expect(mongo.col(XP_COLLECTIONS.leagueMembers).size).toBe(22);
  });

  it("reports who was passed and where the user stands", async () => {
    for (const id of ["a", "b", "c", "d", "e"]) addUser(id, { name: `${id.toUpperCase()}x` });
    await recordLeagueXp("a", 100, NOW);
    await recordLeagueXp("b", 80, NOW);
    await recordLeagueXp("c", 60, NOW);
    await recordLeagueXp("d", 40, NOW);
    const effect = await recordLeagueXp("e", 90, NOW);
    expect(effect).toMatchObject({ rankAfter: 2, size: 5, weekXp: 90, rankBefore: null });
    expect(effect!.passed.map((p) => [p.userId, p.rankBefore, p.rankAfter])).toEqual([["b", 2, 3], ["c", 3, 4], ["d", 4, 5]]);
    const pos = positionOf(effect!.standings, "c", 0)!;
    expect(pos).toMatchObject({ rank: 4, size: 5, gapToNext: 21, nextName: "Bx", leaderName: "Ax", gapToLeader: 41 });
  });

  it("membersPassed flags a member pushed out of the promotion places", () => {
    const mk = (rows: Array<[string, number]>) => toStandings(rows.map(([userId, weekXp], i) => ({ userId, firstName: userId, weekXp, lastXpAtMs: i })), 1);
    const names = "abcdefghij".split("");
    const before = mk(names.map((n, i) => [n, 100 - i * 10] as [string, number]));
    const after = mk(names.map((n, i) => [n, n === "j" ? 95 : 100 - i * 10] as [string, number]));
    const passed = membersPassed(before, after, "j");
    expect(passed.find((p) => p.userId === "c")).toMatchObject({ rankBefore: 3, rankAfter: 4, lostPromotion: true });
    expect(passed.find((p) => p.userId === "b")).toMatchObject({ lostPromotion: false });
    expect(passed.find((p) => p.userId === "a")).toBeUndefined();
  });

  it("rollover: top 3 promoted, bottom 3 relegated, results stored, next week starts in the new tier", async () => {
    // a Silver cohort of 10
    for (let i = 0; i < 10; i++) {
      addUser(`s${i}`, { name: `S${"abcdefghij"[i]} X` });
      mongo.col(XP_COLLECTIONS.leagueUsers).set(`s${i}`, { _id: `s${i}`, tier: 1, lastWeekKey: "2026-12-07", lastResult: { weekKey: "2026-12-07" } });
      await recordLeagueXp(`s${i}`, 100 - i * 10, NOW);
    }
    expect(await finalizeLeagueWeek(WEEK, NOW)).toMatchObject({ ran: false }); // week still open
    expect(await finalizeLeagueWeek(WEEK, NEXT_MONDAY)).toEqual({ ran: true, cohorts: 1, members: 10 });
    expect(await finalizeLeagueWeek(WEEK, NEXT_MONDAY)).toMatchObject({ ran: false }); // once

    const users = mongo.col(XP_COLLECTIONS.leagueUsers);
    expect([0, 1, 2].map((i) => users.get(`s${i}`)!.tier)).toEqual([2, 2, 2]);
    expect([3, 4, 5, 6].map((i) => users.get(`s${i}`)!.tier)).toEqual([1, 1, 1, 1]);
    expect([7, 8, 9].map((i) => users.get(`s${i}`)!.tier)).toEqual([0, 0, 0]);
    expect(users.get("s4")!.lastResult).toMatchObject({ weekKey: WEEK, tier: 1, rank: 5, size: 10, xp: 60, outcome: "stayed", newTier: 1, winnerName: "Sa", winnerXp: 100, promoteCount: 3, gapToPromotion: 21 });
    expect(users.get("s9")!.lastResult).toMatchObject({ outcome: "relegated", newTier: 0 });

    const view = await getLeagueView("s0", NEXT_MONDAY);
    expect(view).toMatchObject({ joined: false, tier: { name: "Gold" }, lastWeek: { outcome: "promoted", rank: 1, tierName: "Silver", newTierName: "Gold" } });
    // the new week starts at 0 in the new tier
    const effect = await recordLeagueXp("s0", 10, NEXT_MONDAY);
    expect(effect).toMatchObject({ tier: 2, weekKey: "2026-12-21", weekXp: 10 });
  });

  it("first XP of the new week before the tick has closed last week still lands in the right tier", async () => {
    for (let i = 0; i < 9; i++) {
      addUser(`s${i}`);
      await recordLeagueXp(`s${i}`, 100 - i * 10, NOW);
    }
    const effect = await recordLeagueXp("s0", 5, NEXT_MONDAY); // no finalizeLeagueWeek yet
    expect(effect).toMatchObject({ tier: 1, weekKey: "2026-12-21" }); // Bronze → Silver
    // the tick closing the week afterwards does not undo or repeat anything
    await finalizeLeagueWeek(WEEK, NEXT_MONDAY);
    expect(mongo.col(XP_COLLECTIONS.leagueUsers).get("s0")).toMatchObject({ tier: 1, lastWeekKey: "2026-12-21" });
    expect(mongo.col(XP_COLLECTIONS.leagueUsers).get("s1")).toMatchObject({ tier: 1 });
  });

  it("missing whole weeks costs a tier per missed week on return", async () => {
    addUser("u1");
    mongo.col(XP_COLLECTIONS.leagueUsers).set("u1", { _id: "u1", tier: 3, lastWeekKey: "2026-11-30", lastResult: { weekKey: "2026-11-30" } });
    const member = await ensureLeagueMembership("u1", NOW); // one whole week (Dec 7) missed
    expect(member!.tier).toBe(2);
  });
});
