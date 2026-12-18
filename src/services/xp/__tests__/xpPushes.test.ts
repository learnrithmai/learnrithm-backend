/**
 * XP economy pushes: exact copy, caps, quiet hours, the weekly rollover on the
 * tick, Pro pass expiry, and the Live Activity payloads.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  prisma: {} as Record<string, any>,
  sendToDevices: vi.fn(),
  lastLearningAt: vi.fn(),
  sendLiveActivityPush: vi.fn(),
  tokens: [] as Array<Record<string, unknown>>,
}));
vi.mock("@/config/db/prisma", () => ({
  default: new Proxy({}, { get: (_t, k: string) => h.prisma[k] }),
  prisma: new Proxy({}, { get: (_t, k: string) => h.prisma[k] }),
}));
vi.mock("@/utils/chalkLogger", () => ({
  default: { info: vi.fn(), success: vi.fn(), warning: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("@/services/deviceService", () => ({ getActiveDevices: vi.fn(async () => [{ id: "d1", pushToken: "ExponentPushToken[x]" }]) }));
vi.mock("@/services/expoNotificationService", () => ({ sendToDevices: h.sendToDevices, sendExpoNotificationToUsers: vi.fn() }));
vi.mock("@/services/activityService", () => ({ lastLearningAt: h.lastLearningAt, recordEvent: vi.fn() }));
vi.mock("@/services/quiz/questionOfTheDay", () => ({ getQuestionOfTheDay: vi.fn() }));
vi.mock("@/services/study/studyExams", () => ({ getStudyToday: vi.fn() }));
vi.mock("@/services/study/studyStore", () => ({ findUpcomingExams: vi.fn(async () => []) }));
vi.mock("@/services/oneSignalService", () => ({ notifyLimitApproaching: vi.fn(), notifyLimitReached: vi.fn() }));
vi.mock("@/services/notifications/apnsLiveActivity", () => ({ sendLiveActivityPush: h.sendLiveActivityPush }));
vi.mock("@/services/notifications/liveActivityTokens", () => ({
  findTokensForUserKind: vi.fn(async (userId: string, kind: string) => h.tokens.filter((t) => t.userId === userId && t.kind === kind)),
  expireLiveActivityToken: vi.fn(),
}));

import { NotificationReason } from "@/notifications/constants";
import { XP_PRO_PASS_PLAN } from "@/config/xpEconomy";
import { __setXpRunCommandForTests, XP_COLLECTIONS } from "@/services/xp/xpStore";
import { recordLeagueXp, positionOf, toStandings, getLeagueView } from "@/services/xp/leagues";
import { grantProPass } from "@/services/xp/proPass";
import {
  coinsFreezeCopy,
  coinsProPassCopy,
  doubleUnusedCopy,
  finalHourCopy,
  leagueClosePhrase,
  localClock,
  nearLevelCopy,
  newWeekCopy,
  notifyPassed,
  outOfPromotionCopy,
  passedCopy,
  proPassEndedCopy,
  proPassEndingCopy,
  relegationZoneCopy,
  resultCopy,
  runXpEconomyTick,
  sendXpPush,
  streakMilestoneCopy,
  threeHoursCopy,
} from "@/services/xp/xpPushes";
import { doubleXpContentState, leagueContentState, leagueLiveActivityState, leagueLiveEligible, proPassContentState, pushXpLiveActivity } from "@/services/xp/xpLiveActivity";
import { cumulativeXpForLevel } from "@/utils/xpLeveling";
import { createFakeMongo } from "./fakeMongo";
import { createFakePrisma } from "./fakePrisma";

const WED = new Date("2026-12-16T12:00:00Z");
let mongo: ReturnType<typeof createFakeMongo>;

function addUser(id: string, over: Record<string, unknown> = {}, progress: Record<string, unknown> = {}) {
  h.prisma.user.rows.push({ id, email: `${id}@example.com`, name: `${id[0].toUpperCase()}${id.slice(1)} Surname`, timezone: "UTC", notificationsEnabled: true, isPro: false, plan: "free", subscriptionPlan: null, subscriptionExpiresAt: null, ...over });
  h.prisma.userProgress.rows.push({ id: `p-${id}`, userId: id, currentXp: 0, coins: 0, currentStreak: 0, streakFreezeCount: 0, ...progress });
}
const logs = () => h.prisma.notificationLog.rows as Array<Record<string, any>>;
const sent = () => logs().filter((l) => l.status === "sent");

afterEach(() => vi.useRealTimers());
beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(WED);
  h.prisma = createFakePrisma();
  h.prisma.notificationPreference = { findUnique: async () => null };
  mongo = createFakeMongo();
  __setXpRunCommandForTests(mongo.run);
  h.tokens = [];
  h.sendToDevices.mockResolvedValue({ results: [{ success: true, providerTicketId: "t1" }] });
  h.lastLearningAt.mockResolvedValue(new Date(WED.getTime() - 3_600_000));
  h.sendLiveActivityPush.mockResolvedValue({ ok: true });
});

// ─── copy ────────────────────────────────────────────────────────────────────

describe("copy (exact templates, real data only)", () => {
  const result = { weekKey: "2026-12-14", tier: 1, rank: 5, size: 20, xp: 310, outcome: "stayed" as const, newTier: 1, winnerName: "Amara", winnerXp: 940, promoteCount: 3, gapToPromotion: 85, finalizedAtMs: 0 };

  it("Monday new week", () => {
    expect(newWeekCopy(result)).toEqual({ title: "New week. Everyone's back to 0 XP", body: "Last week Amara won your league with 940 XP. You finished 5th. First session today pays double." });
    expect(newWeekCopy({ ...result, rank: 1 })!.body).toBe("Last week you won your league with 940 XP. First session today pays double.");
    expect(newWeekCopy({ ...result, winnerXp: 0 })).toBeNull();
  });
  it("passed (no he/she)", () => {
    expect(passedCopy({ name: "Tobi", gap: 35, rank: 4 })).toEqual({ title: "Tobi just passed you", body: "Tobi is 35 XP ahead and you've dropped to 4th. One quiz takes it back." });
    expect(passedCopy({ name: "", gap: 35, rank: 4 })).toBeNull();
  });
  it("out of promotion", () => {
    expect(outOfPromotionCopy({ nextTier: "Gold", rank: 4, gap: 12, name: "Tobi", promoteCount: 3 })).toEqual({ title: "You've slipped out of the top 3", body: "You were going up to Gold. You're 4th now, 12 XP behind Tobi." });
    expect(outOfPromotionCopy({ nextTier: null, rank: 4, gap: 12, name: "Tobi", promoteCount: 3 })).toBeNull();
  });
  it("relegation zone on Saturday", () => {
    expect(relegationZoneCopy({ rank: 18, size: 20, lowerTier: "Bronze", relegateCount: 3, gap: 40, when: "on Sunday night" })).toEqual({ title: "You're 18th of 20", body: "The bottom 3 drop to Bronze on Sunday night. 40 XP gets you safe." });
    expect(relegationZoneCopy({ rank: 18, size: 20, lowerTier: null, relegateCount: 0, gap: 40, when: "x" })).toBeNull();
  });
  it("Sunday, 3 hours left", () => {
    const st = toStandings([{ userId: "a", firstName: "Amara", weekXp: 300, lastXpAtMs: 1 }, { userId: "b", firstName: "Tobi", weekXp: 250, lastXpAtMs: 2 }, { userId: "c", firstName: "Zed", weekXp: 100, lastXpAtMs: 3 }], 1);
    expect(threeHoursCopy({ tier: "Silver", pos: positionOf(st, "b", 1)! })).toEqual({ title: "3 hours left in Silver League", body: "You're 2nd. Amara leads by 50 XP. One study session could win the week." });
    expect(threeHoursCopy({ tier: "Silver", pos: positionOf(st, "a", 1)! })!.body).toBe("You're 1st. Tobi is 50 XP behind. One study session keeps the week.");
  });
  it("Sunday, final hour — closing time in the user's own zone", () => {
    const end = new Date("2026-12-21T00:00:00Z");
    expect(finalHourCopy({ gap: 30, closesAt: localClock(end, "UTC") })).toEqual({ title: "30 XP from 1st place", body: "The league closes at midnight. A 10-minute session is enough." });
    expect(finalHourCopy({ gap: 30, closesAt: localClock(end, "Africa/Lagos") })!.body).toBe("The league closes at 1:00 AM. A 10-minute session is enough.");
    expect(localClock(end, "Asia/Tokyo")).toBe("9:00 AM");
    expect(leagueClosePhrase(end, "UTC")).toBe("on Sunday night");
    expect(leagueClosePhrase(end, "Africa/Lagos")).toBe("on Sunday night");
    expect(leagueClosePhrase(end, "America/Los_Angeles")).toBe("on Sunday at 4:00 PM");
    expect(leagueClosePhrase(end, "Asia/Tokyo")).toBe("on Monday at 9:00 AM");
  });
  it("promoted / relegated / stayed", () => {
    expect(resultCopy({ ...result, outcome: "promoted", rank: 2, newTier: 2 })).toEqual({ title: "You're in Gold League", body: "You finished 2nd of 20 with 310 XP. Tougher league starts now." });
    expect(resultCopy({ ...result, outcome: "relegated", rank: 19, newTier: 0, xp: 15 })).toEqual({ title: "You dropped to Bronze", body: "You finished 19th with 15 XP. Amara won with 940. New week, clean start." });
    expect(resultCopy(result)).toEqual({ title: "5th in Silver this week", body: "Top 3 went up to Gold. You were 85 XP short. It resets now." });
    // Diamond: nowhere to go up, so the line doesn't claim anyone did
    expect(resultCopy({ ...result, tier: 4, newTier: 4, promoteCount: 0, gapToPromotion: 0 })!.body).toBe("Amara won with 940 XP. You finished with 310. It resets now.");
  });
  it("economy nudges", () => {
    expect(doubleUnusedCopy()).toEqual({ title: "Your double XP is still unused", body: "The first session of the day pays 2×. It expires at midnight." });
    expect(nearLevelCopy({ gap: 25, level: 5, unlock: "a bronze profile frame" })).toEqual({ title: "25 XP to Level 5", body: "Level 5 unlocks a bronze profile frame. One quiz gets you there." });
    expect(nearLevelCopy({ gap: 25, level: 6, unlock: null })).toBeNull();
    expect(coinsFreezeCopy({ coins: 130, streak: 9 })).toEqual({ title: "You have 130 coins", body: "That's enough for a streak freeze. Your 9-day streak has no cover right now." });
    expect(coinsProPassCopy({ coins: 1040 })).toEqual({ title: "You can unlock Pro for 24 hours", body: "You've saved 1,040 coins. Unlimited courses and videos for a day." });
  });
  it("Pro pass and streak milestone", () => {
    expect(proPassEndingCopy({ endsAtLocal: "6:30 PM", hoursLeft: 2 })).toEqual({ title: "Your Pro pass ends at 6:30 PM", body: "2 hours of unlimited courses left. Make one more before it goes." });
    expect(proPassEndedCopy({ courses: 3 })).toEqual({ title: "Your Pro day is over", body: "You made 3 courses. They're still yours. Pro keeps it that way." });
    expect(proPassEndedCopy({ courses: 1 }).body).toBe("You made 1 course. It's still yours. Pro keeps it that way.");
    // nothing measurable → no invented counts
    expect(proPassEndedCopy({ courses: null }).body).toBe("Everything you made is still yours. Pro keeps the limits off.");
    expect(streakMilestoneCopy({ streak: 7, coins: 50, pct: 35 })).toEqual({ title: "7-day streak. 50 coins added", body: "Your XP bonus is now +35%. Miss tomorrow and it goes back to 0." });
    expect(streakMilestoneCopy({ streak: 7, coins: 50, pct: 35, hasFreeze: true })!.body).toBe("Your XP bonus is now +35%. Your streak freeze covers one missed day.");
  });
});

// ─── delivery rules ──────────────────────────────────────────────────────────

describe("sendXpPush", () => {
  const push = (over: Record<string, unknown> = {}) =>
    sendXpPush({ userId: "u1", reason: NotificationReason.LEAGUE_3H_LEFT, copy: { title: "t", body: "b" }, key: "k1", now: WED, ...over } as never);

  it("sends with a route for the app and logs it", async () => {
    addUser("u1");
    expect(await push()).toMatchObject({ sent: true });
    expect(h.sendToDevices.mock.calls[0][3]).toMatchObject({ type: "league", route: "league", reason: "LEAGUE_3H_LEFT" });
    expect(sent()[0]).toMatchObject({ userId: "u1", reason: "LEAGUE_3H_LEFT", idempotencyKey: "u1:LEAGUE_3H_LEFT:k1" });
    expect(await push()).toMatchObject({ sent: false, skipped: "duplicate" });
  });

  it("routes: shop and streak", async () => {
    addUser("u1");
    await push({ reason: NotificationReason.COINS_FREEZE_AFFORDABLE, key: "a" });
    await push({ reason: NotificationReason.STREAK_MILESTONE_COINS, key: "b" });
    expect(h.sendToDevices.mock.calls.map((c) => [c[3].type, c[3].route])).toEqual([["shop", "shop"], ["streak", "streak"]]);
  });

  it("no copy (missing data) → nothing is sent", async () => {
    addUser("u1");
    expect(await push({ copy: null })).toEqual({ sent: false, skipped: "no_data" });
  });

  it("quiet hours are 22:00–07:00 local; only the close final-hour push may ignore them", async () => {
    addUser("u1", { timezone: "Africa/Lagos" });
    const night = new Date("2026-12-16T22:30:00Z"); // 23:30 in Lagos
    expect(await push({ now: night })).toMatchObject({ skipped: "quiet_hours" });
    expect(await push({ now: new Date("2026-12-16T05:30:00Z") })).toMatchObject({ skipped: "quiet_hours" }); // 06:30
    expect(await push({ now: new Date("2026-12-16T06:05:00Z") })).toMatchObject({ sent: true }); // 07:05
    expect(await push({ now: night, reason: NotificationReason.LEAGUE_1H_LEFT, ignoreQuietHours: true })).toMatchObject({ sent: true });
  });

  it("at most 2 league pushes a day, at most 1 'passed you'", async () => {
    addUser("u1");
    expect(await push({ reason: NotificationReason.LEAGUE_PASSED, key: "a" })).toMatchObject({ sent: true });
    expect(await push({ reason: NotificationReason.LEAGUE_OUT_OF_PROMOTION, key: "b" })).toMatchObject({ skipped: "passed_cap" });
    expect(await push({ reason: NotificationReason.LEAGUE_3H_LEFT, key: "c" })).toMatchObject({ sent: true });
    expect(await push({ reason: NotificationReason.LEAGUE_RELEGATION_ZONE, key: "d" })).toMatchObject({ skipped: "league_cap" });
    // other kinds are not affected by the league cap
    expect(await push({ reason: NotificationReason.STREAK_MILESTONE_COINS, key: "e" })).toMatchObject({ sent: true });
  });

  it("one economy nudge a day", async () => {
    addUser("u1");
    expect(await push({ reason: NotificationReason.XP_NEAR_LEVEL, key: "a" })).toMatchObject({ sent: true });
    expect(await push({ reason: NotificationReason.COINS_FREEZE_AFFORDABLE, key: "b" })).toMatchObject({ skipped: "nudge_cap" });
  });

  it("users inactive for more than 7 days get only the Monday new-week push", async () => {
    addUser("u1");
    h.lastLearningAt.mockResolvedValue(new Date(WED.getTime() - 8 * 86_400_000));
    expect(await push()).toMatchObject({ skipped: "inactive" });
    expect(await push({ reason: NotificationReason.XP_DOUBLE_UNUSED })).toMatchObject({ skipped: "inactive" });
    expect(await push({ reason: NotificationReason.LEAGUE_NEW_WEEK })).toMatchObject({ sent: true });
  });

  it("respects notification settings", async () => {
    addUser("off", { notificationsEnabled: false });
    expect(await push({ userId: "off" })).toMatchObject({ skipped: "disabled" });
    addUser("u1");
    h.prisma.notificationPreference = { findUnique: async () => ({ reengagement: false }) };
    expect(await push()).toMatchObject({ skipped: "category_disabled" });
  });
});

// ─── passed ──────────────────────────────────────────────────────────────────

describe("passed in the league", () => {
  it("tells the member who was overtaken, by first name, with the real gap and rank", async () => {
    for (const id of ["amara", "tobi", "zed"]) addUser(id);
    await recordLeagueXp("amara", 100, WED);
    await recordLeagueXp("tobi", 80, WED);
    const effect = await recordLeagueXp("zed", 90, WED);
    expect(await notifyPassed(effect!, WED)).toBe(1);
    expect(sent()[0]).toMatchObject({ userId: "tobi", reason: "LEAGUE_PASSED", title: "Zed just passed you", body: "Zed is 10 XP ahead and you've dropped to 3rd. One quiz takes it back." });
    expect(JSON.stringify(sent())).not.toContain("Surname");
  });

  it("'slipped out of the top 3' when the pass costs a promotion place", async () => {
    const ids = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"];
    ids.forEach((id) => addUser(id, { name: `${id.toUpperCase()}na Surname` }));
    for (const [i, id] of ids.entries()) await recordLeagueXp(id, 100 - i * 10, WED);
    const effect = await recordLeagueXp("j", 85, WED); // j: 10 → 95, now 2nd; c drops 3rd → 4th
    await notifyPassed(effect!, WED);
    const c = sent().find((l) => l.userId === "c")!;
    expect(c).toMatchObject({ reason: "LEAGUE_OUT_OF_PROMOTION", title: "You've slipped out of the top 3", body: "You were going up to Silver. You're 4th now, 11 XP behind Bna." });
    expect(sent().find((l) => l.userId === "b")).toMatchObject({ reason: "LEAGUE_PASSED" });
  });
});

// ─── tick ────────────────────────────────────────────────────────────────────

describe("tick", () => {
  async function cohort(tier: number, xps: number[], when: Date) {
    for (const [i, xp] of xps.entries()) {
      const id = `m${i}`;
      addUser(id, { name: `${"ABCDEFGHIJKLMNOPQRST"[i]}ara Surname` });
      mongo.col(XP_COLLECTIONS.leagueUsers).set(id, { _id: id, tier, lastWeekKey: "2026-12-07", lastResult: { weekKey: "2026-12-07", newWeekPushAtMs: 1 } });
      await recordLeagueXp(id, xp, when);
    }
  }
  const xps10 = [300, 280, 260, 200, 180, 160, 140, 60, 40, 20];

  it("Monday: closes last week, sends the result first and the new-week push hours later", async () => {
    await cohort(1, xps10, WED);
    const monday9 = new Date("2026-12-21T09:00:00Z");
    vi.setSystemTime(monday9);
    h.lastLearningAt.mockResolvedValue(new Date(monday9.getTime() - 86_400_000));
    const s1 = await runXpEconomyTick(monday9);
    expect(s1).toMatchObject({ weeksClosed: 1, results: 10, newWeek: 0 });
    const by = (id: string) => sent().filter((l) => l.userId === id);
    expect(by("m0")[0]).toMatchObject({ reason: "LEAGUE_PROMOTED", title: "You're in Gold League", body: "You finished 1st of 10 with 300 XP. Tougher league starts now." });
    expect(by("m4")[0]).toMatchObject({ reason: "LEAGUE_STAYED", title: "5th in Silver this week", body: "Top 3 went up to Gold. You were 81 XP short. It resets now." });
    expect(by("m9")[0]).toMatchObject({ reason: "LEAGUE_RELEGATED", title: "You dropped to Bronze", body: "You finished 10th with 20 XP. Aara won with 300. New week, clean start." });

    // 15 minutes later: nothing new
    expect(await runXpEconomyTick(new Date(monday9.getTime() + 15 * 60_000))).toMatchObject({ results: 0, newWeek: 0 });
    // after the gap: the new-week push, once
    const later = new Date(monday9.getTime() + 3 * 3_600_000 + 60_000);
    vi.setSystemTime(later);
    expect(await runXpEconomyTick(later)).toMatchObject({ results: 0, newWeek: 10 });
    expect(by("m4")[1]).toMatchObject({ reason: "LEAGUE_NEW_WEEK", title: "New week. Everyone's back to 0 XP", body: "Last week Aara won your league with 300 XP. You finished 5th. First session today pays double." });
    expect(await runXpEconomyTick(new Date(later.getTime() + 15 * 60_000))).toMatchObject({ results: 0, newWeek: 0 });
    expect(by("m4")).toHaveLength(2); // the day's two league pushes
  });

  it("Monday in quiet hours waits for the morning", async () => {
    await cohort(1, xps10, WED);
    const midnight = new Date("2026-12-21T00:07:00Z");
    vi.setSystemTime(midnight);
    expect(await runXpEconomyTick(midnight)).toMatchObject({ weeksClosed: 1, results: 0 });
    expect(sent()).toHaveLength(0);
  });

  it("a user inactive for more than 7 days gets only the new-week push", async () => {
    await cohort(1, xps10, WED);
    const monday9 = new Date("2026-12-21T09:00:00Z");
    vi.setSystemTime(monday9);
    h.lastLearningAt.mockResolvedValue(new Date(monday9.getTime() - 9 * 86_400_000));
    expect(await runXpEconomyTick(monday9)).toMatchObject({ results: 0 });
    const later = new Date(monday9.getTime() + 4 * 3_600_000);
    vi.setSystemTime(later);
    expect(await runXpEconomyTick(later)).toMatchObject({ newWeek: 10 });
    expect(new Set(sent().map((l) => l.reason))).toEqual(new Set(["LEAGUE_NEW_WEEK"]));
  });

  it("Saturday: only the drop zone is warned, with the XP that makes them safe", async () => {
    await cohort(1, xps10, WED);
    const saturday = new Date("2026-12-19T12:00:00Z");
    vi.setSystemTime(saturday);
    h.lastLearningAt.mockResolvedValue(new Date(saturday.getTime() - 86_400_000));
    expect(await runXpEconomyTick(saturday)).toMatchObject({ league: 3 });
    expect(sent().map((l) => l.userId).sort()).toEqual(["m7", "m8", "m9"]);
    expect(sent().find((l) => l.userId === "m8")).toMatchObject({ reason: "LEAGUE_RELEGATION_ZONE", title: "You're 9th of 10", body: "The bottom 3 drop to Bronze on Sunday night. 101 XP gets you safe." });
    expect(await runXpEconomyTick(new Date(saturday.getTime() + 3_600_000))).toMatchObject({ league: 0 }); // once a week
  });

  it("Sunday: 3 hours left for everyone; final hour only for a close race, even in quiet hours", async () => {
    await cohort(1, xps10, WED);
    const threeLeft = new Date("2026-12-20T21:05:00Z");
    vi.setSystemTime(threeLeft);
    h.lastLearningAt.mockResolvedValue(new Date(threeLeft.getTime() - 86_400_000));
    expect(await runXpEconomyTick(threeLeft)).toMatchObject({ league: 10 });
    expect(sent().find((l) => l.userId === "m1")).toMatchObject({ title: "3 hours left in Silver League", body: "You're 2nd. Aara leads by 20 XP. One study session could win the week." });

    const finalHour = new Date("2026-12-20T23:10:00Z"); // 23:10 UTC = quiet hours
    vi.setSystemTime(finalHour);
    expect(await runXpEconomyTick(finalHour)).toMatchObject({ league: 2 }); // m1 (21 XP) and m2 (41 XP) are within reach
    const m1 = sent().filter((l) => l.userId === "m1").at(-1)!;
    expect(m1).toMatchObject({ reason: "LEAGUE_1H_LEFT", title: "21 XP from 1st place", body: "The league closes at midnight. A 10-minute session is enough." });
    expect(sent().some((l) => l.userId === "m3" && l.reason === "LEAGUE_1H_LEFT")).toBe(false);
  });

  it("Pro pass: a push 2 hours before the end, then it is revoked and the day is summed up", async () => {
    addUser("u1");
    await grantProPass("u1", WED);
    h.prisma.course.rows.push({ userEmail: "u1@example.com", createdAt: new Date(WED.getTime() + 3_600_000) }, { userEmail: "u1@example.com", createdAt: new Date(WED.getTime() + 7_200_000) });
    const twoLeft = new Date(WED.getTime() + 22 * 3_600_000 + 60_000); // 10:01 next day
    vi.setSystemTime(twoLeft);
    h.lastLearningAt.mockResolvedValue(twoLeft);
    expect(await runXpEconomyTick(twoLeft)).toMatchObject({ proPass: 1 });
    expect(sent()[0]).toMatchObject({ reason: "PRO_PASS_ENDING", title: "Your Pro pass ends at noon", body: "2 hours of unlimited courses left. Make one more before it goes." });
    expect(await runXpEconomyTick(new Date(twoLeft.getTime() + 15 * 60_000))).toMatchObject({ proPass: 0 });

    const over = new Date(WED.getTime() + 24 * 3_600_000 + 5 * 60_000);
    vi.setSystemTime(over);
    expect(await runXpEconomyTick(over)).toMatchObject({ proPass: 1 });
    expect(h.prisma.user.rows[0]).toMatchObject({ isPro: false, plan: "free" });
    expect(h.prisma.user.rows[0].subscriptionPlan).not.toBe(XP_PRO_PASS_PLAN);
    expect(sent()[1]).toMatchObject({ reason: "PRO_PASS_ENDED", title: "Your Pro day is over", body: "You made 2 courses. They're still yours. Pro keeps it that way." });
  });

  it("nudges: double XP unused in the evening; near a level that unlocks something; coins for a freeze", async () => {
    addUser("eve", { timezone: "UTC" }, { currentXp: 500 });
    const evening = new Date("2026-12-16T19:10:00Z");
    vi.setSystemTime(evening);
    h.lastLearningAt.mockResolvedValue(new Date(evening.getTime() - 86_400_000));
    expect(await runXpEconomyTick(evening, { userIds: ["eve"] })).toMatchObject({ nudges: 1 });
    expect(sent()[0]).toMatchObject({ reason: "XP_DOUBLE_UNUSED", title: "Your double XP is still unused" });

    addUser("lvl", {}, { currentXp: cumulativeXpForLevel(5) - 25 });
    addUser("plain", {}, { currentXp: cumulativeXpForLevel(6) - 25 }); // level 6 unlocks nothing → skipped
    addUser("rich", {}, { currentXp: 10, coins: 130, currentStreak: 9 });
    addUser("covered", {}, { currentXp: 10, coins: 130, currentStreak: 9, streakFreezeCount: 1 });
    const noon = new Date("2026-12-16T13:00:00Z");
    vi.setSystemTime(noon);
    await runXpEconomyTick(noon, { userIds: ["lvl", "plain", "rich", "covered"] });
    expect(sent().find((l) => l.userId === "lvl")).toMatchObject({ reason: "XP_NEAR_LEVEL", title: "25 XP to Level 5", body: "Level 5 unlocks a bronze profile frame. One quiz gets you there." });
    expect(sent().find((l) => l.userId === "rich")).toMatchObject({ reason: "COINS_FREEZE_AFFORDABLE", title: "You have 130 coins", body: "That's enough for a streak freeze. Your 9-day streak has no cover right now." });
    expect(sent().some((l) => l.userId === "plain" || l.userId === "covered")).toBe(false);
  });

  it("coins reach the Pro pass price: free users only", async () => {
    addUser("saver", {}, { currentXp: 10, coins: 1040 });
    addUser("payer", { isPro: true, plan: "charged_yearly", subscriptionPlan: "prod_y", subscriptionExpiresAt: new Date("2027-06-01T00:00:00Z") }, { currentXp: 10, coins: 5000 });
    const noon = new Date("2026-12-16T13:00:00Z");
    vi.setSystemTime(noon);
    await runXpEconomyTick(noon, { userIds: ["saver", "payer"] });
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toMatchObject({ userId: "saver", reason: "COINS_PRO_PASS_AFFORDABLE", title: "You can unlock Pro for 24 hours", body: "You've saved 1,040 coins. Unlimited courses and videos for a day." });
    expect(h.sendToDevices.mock.calls[0][3]).toMatchObject({ route: "shop", itemId: "pro_pass_24h" });
  });
});

// ─── live activities ─────────────────────────────────────────────────────────

describe("live activity payloads", () => {
  const end = Date.parse("2026-12-21T00:00:00Z");
  const st = toStandings("abcdefghij".split("").map((id, i) => ({ userId: id, firstName: id.toUpperCase(), weekXp: 600 - i * 60, lastXpAtMs: i })), 1);

  it("league: only in the final 3 hours, in a zone or within reach of promotion", () => {
    const h3 = 3 * 3_600_000;
    expect(leagueLiveEligible(positionOf(st, "a", 1), h3)).toBe(true); // promotion places
    expect(leagueLiveEligible(positionOf(st, "d", 1), h3)).toBe(true); // 61 XP from 3rd
    expect(leagueLiveEligible(positionOf(st, "g", 1), h3)).toBe(false); // mid-table, 241 behind
    expect(leagueLiveEligible(positionOf(st, "j", 1), h3)).toBe(true); // drop zone
    expect(leagueLiveEligible(positionOf(st, "a", 1), h3 + 60_000)).toBe(false); // too early
    expect(leagueLiveEligible(positionOf(st, "a", 1), 0)).toBe(false); // over
  });

  it("content states follow the contract (unix seconds)", () => {
    const now = new Date("2026-12-20T22:00:00Z");
    expect(leagueContentState(positionOf(st, "d", 1)!, 1, end, now, "E")).toEqual({
      kind: "league", tier: 1, tierName: "Silver", rank: 4, size: 10, weekXp: 420, zone: "safe",
      gapToNext: 61, nextName: "C", gapToPromotion: 61, gapToSafety: 0, passedBy: "E", endsAt: end / 1000, updatedAt: now.getTime() / 1000,
    });
    expect(doubleXpContentState(now.getTime() + 1_800_000, now)).toEqual({ kind: "double_xp", multiplier: 2, startedAt: now.getTime() / 1000, endsAt: now.getTime() / 1000 + 1800, updatedAt: now.getTime() / 1000 });
    expect(proPassContentState(1_000_000, 87_400_000, 2, now)).toEqual({ kind: "pro_pass", startedAt: 1000, endsAt: 87_400, coursesMade: 2, updatedAt: now.getTime() / 1000 });
  });

  it("GET /league tells the app whether to start the activity", async () => {
    addUser("u1");
    await recordLeagueXp("u1", 50, WED);
    expect(leagueLiveActivityState(await getLeagueView("u1", WED), WED)).toMatchObject({ eligible: false, contentState: null, startsAt: "2026-12-20T21:00:00.000Z" });
    const late = new Date("2026-12-20T22:00:00Z");
    expect(leagueLiveActivityState(await getLeagueView("u1", late), late)).toMatchObject({ eligible: true, contentState: { kind: "league", rank: 1, zone: "promotion" } });
  });

  it("pushes an update to each registered token and an end event with a dismissal date", async () => {
    h.tokens = [{ _id: "u1:a", userId: "u1", kind: "double_xp", pushToken: "abcd" }, { _id: "u2:a", userId: "u2", kind: "double_xp", pushToken: "ffff" }];
    const state = doubleXpContentState(Date.now() + 1_800_000, new Date());
    expect(await pushXpLiveActivity("u1", "double_xp", state)).toBe(1);
    expect(h.sendLiveActivityPush).toHaveBeenCalledWith({ pushToken: "abcd", event: "update", contentState: state });
    await pushXpLiveActivity("u1", "double_xp", state, { end: true, dismissAfterSeconds: 60 });
    expect(h.sendLiveActivityPush.mock.calls[1][0]).toMatchObject({ event: "end", dismissalDate: Math.floor(Date.now() / 1000) + 60 });
    expect(await pushXpLiveActivity("nobody", "league", state as never)).toBe(0);
  });

  it("the league activity is updated when its owner is passed in the final hours", async () => {
    for (const id of ["amara", "tobi", "zed"]) addUser(id);
    const late = new Date("2026-12-20T22:00:00Z");
    vi.setSystemTime(late);
    h.lastLearningAt.mockResolvedValue(late);
    await recordLeagueXp("amara", 100, late);
    await recordLeagueXp("tobi", 80, late);
    h.tokens = [{ _id: "tobi:a", userId: "tobi", kind: "league", pushToken: "abcd" }];
    await notifyPassed((await recordLeagueXp("zed", 90, late))!, late);
    expect(h.sendLiveActivityPush).toHaveBeenCalledTimes(1);
    expect(h.sendLiveActivityPush.mock.calls[0][0].contentState).toMatchObject({ kind: "league", rank: 3, passedBy: "Zed", zone: "safe", gapToNext: 11, endsAt: end / 1000 });
  });
});
