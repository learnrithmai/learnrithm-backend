/**
 * XP economy pushes + Live Activity updates.
 *
 * Every line of copy is built from real data (names are first names only);
 * when the data a line needs is missing the push is not sent.
 *
 * Rules (config/xpEconomy.ts → XP_PUSH_CONFIG):
 *   - quiet hours 22:00–07:00 local (the user's own window when they set one);
 *     the only exception is the final-hour league push when the race is close;
 *   - at most 2 league pushes per local day, at most 1 "passed you" per day,
 *     at most 1 economy nudge (double XP unused / near level / coins) per day;
 *   - users inactive for more than 7 days get only the Monday new-week push;
 *   - existing notification preferences are respected, and every send is
 *     logged in NotificationLog with an idempotency key.
 *
 * Tap payload: data.type = "league" | "shop" | "xp" | "streak", data.route =
 * "league" | "shop" | "streak" | "progress", data.reason = the reason below.
 *
 * The periodic part runs on the existing 15-minute study-push tick
 * (registerTickExtension); the "passed you" pushes fire from awardXp.
 */
import prisma from "@/config/db/prisma";
import logger from "@/utils/chalkLogger";
import { NotificationReason, NotificationStatus, NotificationType } from "@/notifications/constants";
import { LEAGUE_CONFIG, SHOP_CONFIG, XP_PUSH_CONFIG, DOUBLE_XP_POWER_UP_ID } from "@/config/xpEconomy";
import { isInQuietHours } from "@/services/notifications/eligibility";
import { deliver, DeliverResult, loadRecipient, Recipient, registerTickExtension } from "@/services/notifications/studyPushes";
import { lastLearningAt } from "@/services/activityService";
import { localDayStartUtc, localDayString, localHour } from "@/utils/streakEngine";
import { levelFromXp } from "@/utils/xpLeveling";
import { getUnifiedSubscriptionStatus } from "@/utils/paymentUtils";
import { getDailyState, setAfterAwardHook } from "@/services/xp/awardXp";
import { setStreakMilestoneHook } from "@/services/xp/streakRewards";
import {
  finalizeDueWeeks,
  LeagueMemberDoc,
  LeagueResult,
  LeagueUserDoc,
  LeagueXpEffect,
  MyPosition,
  positionOf,
  Standing,
  toStandings,
  visibleMembers,
} from "@/services/xp/leagues";
import {
  leagueWeekEnd,
  leagueWeekKey,
  leagueWeekStart,
  leagueZones,
  MAX_TIER,
  ordinal,
  previousWeekKey,
  tierName,
  unlockAtLevel,
} from "@/services/xp/xpMath";
import { XP_COLLECTIONS, xpFind, xpUpdate } from "@/services/xp/xpStore";
import { coursesMadeDuring, expireProPasses, lastProPassStart, runningProPasses } from "@/services/xp/proPass";
import {
  doubleXpContentState,
  leagueContentState,
  leagueLiveEligible,
  proPassContentState,
  pushXpLiveActivity,
} from "@/services/xp/xpLiveActivity";

const MS_HOUR = 3_600_000;
const MS_DAY = 86_400_000;
const SENT = [NotificationStatus.SENT, NotificationStatus.DELIVERED, NotificationStatus.OPENED, NotificationStatus.CONVERTED];

export type Copy = { title: string; body: string };

// ─── formatting (pure) ───────────────────────────────────────────────────────

/** "midnight", "noon", "9:00 PM" — a clock time in the user's zone. */
export function localClock(at: Date, tz: string): string {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", minute: "2-digit", hour12: true }).formatToParts(at);
  } catch {
    parts = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", hour: "numeric", minute: "2-digit", hour12: true }).formatToParts(at);
  }
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const hour = get("hour");
  const minute = get("minute");
  const period = get("dayPeriod").toUpperCase();
  if (minute === "00" && hour === "12") return period === "AM" ? "midnight" : "noon";
  return `${hour}:${minute} ${period}`;
}

function weekday(at: Date, tz: string): string {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "long" }).format(at);
  } catch {
    return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "long" }).format(at);
  }
}

/** When the league closes, said in the user's local terms: "on Sunday night", "on Monday at 9:00 AM". */
export function leagueClosePhrase(weekEnd: Date, tz: string): string {
  const h = localHour(weekEnd, tz);
  if (h < 5) return `on ${weekday(new Date(weekEnd.getTime() - 6 * MS_HOUR), tz)} night`;
  if (h >= 18) return `on ${weekday(weekEnd, tz)} night`;
  return `on ${weekday(weekEnd, tz)} at ${localClock(weekEnd, tz)}`;
}

const xpNum = (n: number) => Math.max(0, Math.round(n)).toLocaleString("en-US");

// ─── copy (pure; null = not enough real data, don't send) ────────────────────

export function newWeekCopy(r: Pick<LeagueResult, "winnerName" | "winnerXp" | "rank">): Copy | null {
  if (!r.winnerName || !(r.winnerXp > 0)) return null;
  const title = "New week. Everyone's back to 0 XP";
  if (r.rank === 1) return { title, body: `Last week you won your league with ${xpNum(r.winnerXp)} XP. First session today pays double.` };
  return { title, body: `Last week ${r.winnerName} won your league with ${xpNum(r.winnerXp)} XP. You finished ${ordinal(r.rank)}. First session today pays double.` };
}

export function passedCopy(v: { name: string; gap: number; rank: number }): Copy | null {
  if (!v.name || !(v.gap > 0)) return null;
  return { title: `${v.name} just passed you`, body: `${v.name} is ${xpNum(v.gap)} XP ahead and you've dropped to ${ordinal(v.rank)}. One quiz takes it back.` };
}

export function outOfPromotionCopy(v: { nextTier: string | null; rank: number; gap: number; name: string | null; promoteCount: number }): Copy | null {
  if (!v.nextTier || !v.name || !(v.gap > 0) || v.promoteCount < 1) return null;
  return {
    title: v.promoteCount === 1 ? "You've slipped out of 1st place" : `You've slipped out of the top ${v.promoteCount}`,
    body: `You were going up to ${v.nextTier}. You're ${ordinal(v.rank)} now, ${xpNum(v.gap)} XP behind ${v.name}.`,
  };
}

export function relegationZoneCopy(v: { rank: number; size: number; lowerTier: string | null; relegateCount: number; gap: number; when: string }): Copy | null {
  if (!v.lowerTier || v.relegateCount < 1 || !(v.gap > 0)) return null;
  const who = v.relegateCount === 1 ? "Last place drops" : `The bottom ${v.relegateCount} drop`;
  return { title: `You're ${ordinal(v.rank)} of ${v.size}`, body: `${who} to ${v.lowerTier} ${v.when}. ${xpNum(v.gap)} XP gets you safe.` };
}

export function threeHoursCopy(v: { tier: string; pos: MyPosition }): Copy | null {
  const { pos } = v;
  const title = `3 hours left in ${v.tier} League`;
  if (pos.rank === 1) {
    if (!pos.runnerUpName) return null;
    return { title, body: `You're 1st. ${pos.runnerUpName} is ${xpNum(pos.leadOverRunnerUp)} XP behind. One study session keeps the week.` };
  }
  if (!(pos.leaderXp > pos.weekXp)) return null;
  return { title, body: `You're ${ordinal(pos.rank)}. ${pos.leaderName} leads by ${xpNum(pos.leaderXp - pos.weekXp)} XP. One study session could win the week.` };
}

export function finalHourCopy(v: { gap: number; closesAt: string }): Copy | null {
  if (!(v.gap > 0)) return null;
  return { title: `${xpNum(v.gap)} XP from 1st place`, body: `The league closes at ${v.closesAt}. A 10-minute session is enough.` };
}

export function resultCopy(r: LeagueResult): Copy | null {
  if (!(r.size > 0)) return null;
  const tier = tierName(r.tier);
  const next = r.tier < MAX_TIER ? tierName(r.tier + 1) : null;
  if (r.outcome === "promoted") {
    return { title: `You're in ${tierName(r.newTier)} League`, body: `You finished ${ordinal(r.rank)} of ${r.size} with ${xpNum(r.xp)} XP. Tougher league starts now.` };
  }
  if (r.outcome === "relegated") {
    if (!r.winnerName) return null;
    return { title: `You dropped to ${tierName(r.newTier)}`, body: `You finished ${ordinal(r.rank)} with ${xpNum(r.xp)} XP. ${r.winnerName} won with ${xpNum(r.winnerXp)}. New week, clean start.` };
  }
  const title = `${ordinal(r.rank)} in ${tier} this week`;
  if (next && r.promoteCount > 0 && r.gapToPromotion > 0) {
    const who = r.promoteCount === 1 ? "1st place went" : `Top ${r.promoteCount} went`;
    return { title, body: `${who} up to ${next}. You were ${xpNum(r.gapToPromotion)} XP short. It resets now.` };
  }
  // Top tier (nowhere to go up) or nobody was promoted.
  if (r.rank === 1) return { title, body: `You won ${tier} with ${xpNum(r.xp)} XP. It resets now.` };
  if (!r.winnerName) return null;
  return { title, body: `${r.winnerName} won with ${xpNum(r.winnerXp)} XP. You finished with ${xpNum(r.xp)}. It resets now.` };
}

export const doubleUnusedCopy = (): Copy => ({ title: "Your double XP is still unused", body: "The first session of the day pays 2×. It expires at midnight." });

export function nearLevelCopy(v: { gap: number; level: number; unlock: string | null }): Copy | null {
  if (!v.unlock || !(v.gap > 0)) return null;
  return { title: `${xpNum(v.gap)} XP to Level ${v.level}`, body: `Level ${v.level} unlocks ${v.unlock}. One quiz gets you there.` };
}

export function coinsFreezeCopy(v: { coins: number; streak: number }): Copy | null {
  if (!(v.streak > 0) || !(v.coins > 0)) return null;
  return { title: `You have ${xpNum(v.coins)} coins`, body: `That's enough for a streak freeze. Your ${v.streak}-day streak has no cover right now.` };
}

export function coinsProPassCopy(v: { coins: number }): Copy | null {
  if (!(v.coins > 0)) return null;
  return { title: "You can unlock Pro for 24 hours", body: `You've saved ${xpNum(v.coins)} coins. Unlimited courses and videos for a day.` };
}

export function proPassEndingCopy(v: { endsAtLocal: string; hoursLeft: number }): Copy {
  const hours = Math.max(1, Math.round(v.hoursLeft));
  return { title: `Your Pro pass ends at ${v.endsAtLocal}`, body: `${hours} hour${hours === 1 ? "" : "s"} of unlimited courses left. Make one more before it goes.` };
}

/** Only courses can be measured (there is no record of videos watched), so only courses are counted. */
export function proPassEndedCopy(v: { courses: number | null }): Copy {
  const title = "Your Pro day is over";
  if (v.courses && v.courses > 0) {
    return { title, body: `You made ${v.courses} course${v.courses === 1 ? "" : "s"}. ${v.courses === 1 ? "It's" : "They're"} still yours. Pro keeps it that way.` };
  }
  return { title, body: "Everything you made is still yours. Pro keeps the limits off." };
}

export function streakMilestoneCopy(v: { streak: number; coins: number; pct: number; hasFreeze?: boolean }): Copy | null {
  if (!(v.streak > 0) || !(v.coins > 0)) return null;
  return {
    title: `${v.streak}-day streak. ${xpNum(v.coins)} coins added`,
    body: v.hasFreeze
      ? `Your XP bonus is now +${v.pct}%. Your streak freeze covers one missed day.`
      : `Your XP bonus is now +${v.pct}%. Miss tomorrow and it goes back to 0.`,
  };
}

// ─── delivery ────────────────────────────────────────────────────────────────

const LEAGUE_REASONS: string[] = [
  NotificationReason.LEAGUE_NEW_WEEK,
  NotificationReason.LEAGUE_PASSED,
  NotificationReason.LEAGUE_OUT_OF_PROMOTION,
  NotificationReason.LEAGUE_RELEGATION_ZONE,
  NotificationReason.LEAGUE_3H_LEFT,
  NotificationReason.LEAGUE_1H_LEFT,
  NotificationReason.LEAGUE_PROMOTED,
  NotificationReason.LEAGUE_RELEGATED,
  NotificationReason.LEAGUE_STAYED,
];
const PASSED_REASONS: string[] = [NotificationReason.LEAGUE_PASSED, NotificationReason.LEAGUE_OUT_OF_PROMOTION];
const NUDGE_REASONS: string[] = [
  NotificationReason.XP_DOUBLE_UNUSED,
  NotificationReason.XP_NEAR_LEVEL,
  NotificationReason.COINS_FREEZE_AFFORDABLE,
  NotificationReason.COINS_PRO_PASS_AFFORDABLE,
];
/** Reasons a user inactive for more than 7 days still gets. */
const INACTIVE_OK: string[] = [NotificationReason.LEAGUE_NEW_WEEK, NotificationReason.PRO_PASS_ENDING, NotificationReason.PRO_PASS_ENDED];

const ROUTE: Record<string, { type: NotificationType; route: string; pref: "milestones" | "reengagement" | "streakReminders" | null }> = {
  [NotificationReason.LEAGUE_NEW_WEEK]: { type: NotificationType.LEAGUE, route: "league", pref: "reengagement" },
  [NotificationReason.LEAGUE_PASSED]: { type: NotificationType.LEAGUE, route: "league", pref: "reengagement" },
  [NotificationReason.LEAGUE_OUT_OF_PROMOTION]: { type: NotificationType.LEAGUE, route: "league", pref: "reengagement" },
  [NotificationReason.LEAGUE_RELEGATION_ZONE]: { type: NotificationType.LEAGUE, route: "league", pref: "reengagement" },
  [NotificationReason.LEAGUE_3H_LEFT]: { type: NotificationType.LEAGUE, route: "league", pref: "reengagement" },
  [NotificationReason.LEAGUE_1H_LEFT]: { type: NotificationType.LEAGUE, route: "league", pref: "reengagement" },
  [NotificationReason.LEAGUE_PROMOTED]: { type: NotificationType.LEAGUE, route: "league", pref: "milestones" },
  [NotificationReason.LEAGUE_RELEGATED]: { type: NotificationType.LEAGUE, route: "league", pref: "milestones" },
  [NotificationReason.LEAGUE_STAYED]: { type: NotificationType.LEAGUE, route: "league", pref: "milestones" },
  [NotificationReason.XP_DOUBLE_UNUSED]: { type: NotificationType.XP_PROGRESS, route: "progress", pref: "reengagement" },
  [NotificationReason.XP_NEAR_LEVEL]: { type: NotificationType.XP_PROGRESS, route: "progress", pref: "reengagement" },
  [NotificationReason.COINS_FREEZE_AFFORDABLE]: { type: NotificationType.XP_SHOP, route: "shop", pref: "streakReminders" },
  [NotificationReason.COINS_PRO_PASS_AFFORDABLE]: { type: NotificationType.XP_SHOP, route: "shop", pref: "reengagement" },
  [NotificationReason.PRO_PASS_ENDING]: { type: NotificationType.XP_SHOP, route: "shop", pref: null },
  [NotificationReason.PRO_PASS_ENDED]: { type: NotificationType.XP_SHOP, route: "shop", pref: null },
  [NotificationReason.STREAK_MILESTONE_COINS]: { type: NotificationType.XP_STREAK, route: "streak", pref: "milestones" },
};

/** Quiet window for these pushes: the user's own when enabled, otherwise 22:00–07:00 local. */
export function inXpQuietHours(r: Recipient, now: Date): boolean {
  const p = r.prefs;
  const start = p?.quietHoursEnabled ? p.quietHoursStart ?? null : XP_PUSH_CONFIG.quietStartHour;
  const end = p?.quietHoursEnabled ? p.quietHoursEnd ?? null : XP_PUSH_CONFIG.quietEndHour;
  return isInQuietHours(localHour(now, r.tz), start, end);
}

async function sentToday(userId: string, reasons: string[], r: Recipient, now: Date): Promise<number> {
  return prisma.notificationLog.count({
    where: { userId, reason: { in: reasons }, status: { in: SENT }, createdAt: { gte: localDayStartUtc(now, r.tz) } },
  });
}

export interface XpPushInput {
  userId: string;
  reason: NotificationReason;
  copy: Copy | null;
  /** Idempotency key suffix (week, level, day…). */
  key: string;
  data?: Record<string, unknown>;
  now: Date;
  ignoreQuietHours?: boolean;
  cache?: Map<string, Recipient | null>;
  recipient?: Recipient | null;
}

export async function sendXpPush(i: XpPushInput): Promise<DeliverResult> {
  if (!i.copy) return { sent: false, skipped: "no_data" };
  const meta = ROUTE[i.reason];
  if (!meta) return { sent: false, skipped: "unknown_reason" };
  const r = i.recipient ?? (await loadRecipient(i.userId, i.cache));
  if (!r) return { sent: false, skipped: "no_user" };
  if (meta.pref && (r.prefs as Record<string, unknown> | null)?.[meta.pref] === false) return { sent: false, skipped: "category_disabled" };
  if (!i.ignoreQuietHours && inXpQuietHours(r, i.now)) return { sent: false, skipped: "quiet_hours" };

  if (!INACTIVE_OK.includes(i.reason)) {
    const last = await lastLearningAt(i.userId);
    if (!last || i.now.getTime() - last.getTime() > XP_PUSH_CONFIG.inactiveDays * MS_DAY) return { sent: false, skipped: "inactive" };
  }
  if (LEAGUE_REASONS.includes(i.reason) && (await sentToday(i.userId, LEAGUE_REASONS, r, i.now)) >= XP_PUSH_CONFIG.maxLeaguePerDay) {
    return { sent: false, skipped: "league_cap" };
  }
  if (PASSED_REASONS.includes(i.reason) && (await sentToday(i.userId, PASSED_REASONS, r, i.now)) >= XP_PUSH_CONFIG.maxPassedPerDay) {
    return { sent: false, skipped: "passed_cap" };
  }
  if (NUDGE_REASONS.includes(i.reason) && (await sentToday(i.userId, NUDGE_REASONS, r, i.now)) >= 1) {
    return { sent: false, skipped: "nudge_cap" };
  }

  return deliver({
    recipient: r,
    type: meta.type,
    reason: i.reason,
    copy: i.copy,
    data: { type: meta.type, route: meta.route, reason: i.reason, ...(i.data ?? {}) },
    idempotencyKey: `${i.userId}:${i.reason}:${i.key}`,
    entityId: i.key,
    entityType: meta.route,
    now: i.now,
    respectQuietHours: false,
    reengagement: false,
  });
}

// ─── event-driven: someone was passed ────────────────────────────────────────

export async function notifyPassed(effect: LeagueXpEffect, now: Date = new Date()): Promise<number> {
  const weekEnd = leagueWeekEnd(now);
  const msLeft = weekEnd.getTime() - now.getTime();
  const { promote } = leagueZones(effect.size, effect.tier);
  let sent = 0;
  for (const p of effect.passed.slice(0, XP_PUSH_CONFIG.maxPassedRecipientsPerAward)) {
    const pos = positionOf(effect.standings, p.userId, effect.tier);
    if (!pos) continue;
    const r = await loadRecipient(p.userId);
    if (!r) continue;
    const day = localDayString(now, r.tz);
    const out = p.lostPromotion && effect.tier < MAX_TIER;
    const res = await sendXpPush({
      userId: p.userId,
      reason: out ? NotificationReason.LEAGUE_OUT_OF_PROMOTION : NotificationReason.LEAGUE_PASSED,
      copy: out
        ? outOfPromotionCopy({ nextTier: tierName(effect.tier + 1), rank: pos.rank, gap: pos.gapToPromotion ?? 0, name: pos.promotionName, promoteCount: promote })
        : passedCopy({ name: effect.firstName, gap: effect.weekXp - pos.weekXp, rank: pos.rank }),
      key: day,
      data: { weekKey: effect.weekKey },
      now,
      recipient: r,
    });
    if (res.sent) sent++;
    if (leagueLiveEligible(pos, msLeft)) {
      await pushXpLiveActivity(p.userId, "league", leagueContentState(pos, effect.tier, weekEnd.getTime(), now, effect.firstName));
    }
  }
  // The awarding user's own activity moves too.
  const mine = positionOf(effect.standings, effect.userId, effect.tier);
  if (mine && leagueLiveEligible(mine, msLeft)) {
    await pushXpLiveActivity(effect.userId, "league", leagueContentState(mine, effect.tier, weekEnd.getTime(), now));
  }
  return sent;
}

// ─── tick steps ──────────────────────────────────────────────────────────────

export interface XpTickStats {
  weeksClosed: number;
  results: number;
  newWeek: number;
  league: number;
  proPass: number;
  nudges: number;
  live: number;
  errors: number;
}

type Cache = Map<string, Recipient | null>;

/** Monday: last week's result, then (a few hours later) the new-week push. */
async function mondayPushes(now: Date, cache: Cache, stats: XpTickStats): Promise<void> {
  const weekStart = leagueWeekStart(now);
  if (now.getTime() - weekStart.getTime() > 3 * MS_DAY) return;
  const prev = previousWeekKey(leagueWeekKey(now));
  const users = await xpFind<LeagueUserDoc & { lastResult: LeagueResult & { resultPushAtMs?: number | null; newWeekPushAtMs?: number | null } }>(
    XP_COLLECTIONS.leagueUsers,
    { "lastResult.weekKey": prev, "lastResult.newWeekPushAtMs": null },
    { limit: XP_PUSH_CONFIG.tickBatchSize }
  );
  for (const u of users) {
    try {
      const r = await loadRecipient(u._id, cache);
      const res = u.lastResult;
      const mark = (field: "resultPushAtMs" | "newWeekPushAtMs") =>
        xpUpdate(XP_COLLECTIONS.leagueUsers, { _id: u._id, "lastResult.weekKey": prev }, { $set: { [`lastResult.${field}`]: now.getTime() } });
      if (!r) {
        await mark("newWeekPushAtMs");
        continue;
      }
      if (inXpQuietHours(r, now)) continue; // try again at the next tick
      if (!res.resultPushAtMs) {
        const reason =
          res.outcome === "promoted" ? NotificationReason.LEAGUE_PROMOTED : res.outcome === "relegated" ? NotificationReason.LEAGUE_RELEGATED : NotificationReason.LEAGUE_STAYED;
        const out = await sendXpPush({ userId: u._id, reason, copy: resultCopy(res), key: prev, data: { weekKey: prev, outcome: res.outcome }, now, recipient: r });
        if (out.sent) stats.results++;
        await mark("resultPushAtMs");
        continue; // the new-week push follows after the gap
      }
      if (now.getTime() - Number(res.resultPushAtMs) < XP_PUSH_CONFIG.mondayGapHours * MS_HOUR) continue;
      const out = await sendXpPush({ userId: u._id, reason: NotificationReason.LEAGUE_NEW_WEEK, copy: newWeekCopy(res), key: prev, data: { weekKey: leagueWeekKey(now) }, now, recipient: r });
      if (out.sent) stats.newWeek++;
      if (out.sent || out.skipped !== "league_cap") await mark("newWeekPushAtMs");
    } catch (err) {
      stats.errors++;
      logger.warn("XpPush", `monday push failed for ${u._id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/** Saturday drop-zone warning, Sunday 3 hours / final hour, and the league Live Activity. */
async function leagueTimedPushes(now: Date, cache: Cache, stats: XpTickStats): Promise<void> {
  const weekEnd = leagueWeekEnd(now);
  const hoursLeft = (weekEnd.getTime() - now.getTime()) / MS_HOUR;
  const saturday = hoursLeft > 24 && hoursLeft <= 48;
  const threeHours = hoursLeft > 2 && hoursLeft <= 3;
  const finalHour = hoursLeft > 0 && hoursLeft <= 1;
  const liveWindow = hoursLeft > 0 && hoursLeft <= XP_PUSH_CONFIG.leagueLiveHours;
  if (!saturday && !threeHours && !finalHour && !liveWindow) return;

  const weekKey = leagueWeekKey(now);
  const byCohort = new Map<string, LeagueMemberDoc[]>();
  let after = "";
  for (;;) {
    const page = await xpFind<LeagueMemberDoc>(XP_COLLECTIONS.leagueMembers, { weekKey, _id: { $gt: after } }, { sort: { _id: 1 }, limit: 1000 });
    const shown = await visibleMembers(page);
    for (const m of shown) {
      if (!m.cohortId) continue;
      const list = byCohort.get(m.cohortId) ?? [];
      list.push(m);
      byCohort.set(m.cohortId, list);
    }
    if (page.length < 1000) break;
    after = page[page.length - 1]._id;
  }

  for (const members of byCohort.values()) {
    const tier = members[0].tier;
    const standings: Standing[] = toStandings(members, tier);
    const { relegate } = leagueZones(standings.length, tier);
    for (const s of standings) {
      try {
        const pos = positionOf(standings, s.userId, tier);
        if (!pos) continue;
        const common = { userId: s.userId, key: weekKey, data: { weekKey }, now, cache };
        if (saturday && pos.zone === "relegation") {
          const r = await loadRecipient(s.userId, cache);
          const out = await sendXpPush({
            ...common,
            recipient: r,
            reason: NotificationReason.LEAGUE_RELEGATION_ZONE,
            copy: relegationZoneCopy({
              rank: pos.rank,
              size: pos.size,
              lowerTier: tier > 0 ? tierName(tier - 1) : null,
              relegateCount: relegate,
              gap: pos.gapToSafety,
              when: leagueClosePhrase(weekEnd, r?.tz ?? LEAGUE_CONFIG.timezone),
            }),
          });
          if (out.sent) stats.league++;
        }
        if (threeHours && standings.length > 1) {
          const out = await sendXpPush({ ...common, reason: NotificationReason.LEAGUE_3H_LEFT, copy: threeHoursCopy({ tier: tierName(tier), pos }) });
          if (out.sent) stats.league++;
        }
        if (finalHour && pos.rank > 1 && pos.gapToLeader <= XP_PUSH_CONFIG.finalHourMaxGap) {
          const r = await loadRecipient(s.userId, cache);
          const out = await sendXpPush({
            ...common,
            recipient: r,
            reason: NotificationReason.LEAGUE_1H_LEFT,
            copy: finalHourCopy({ gap: pos.gapToLeader, closesAt: localClock(weekEnd, r?.tz ?? LEAGUE_CONFIG.timezone) }),
            ignoreQuietHours: true, // the one exception: the race is close and it ends in an hour
          });
          if (out.sent) stats.league++;
        }
        if (liveWindow && leagueLiveEligible(pos, weekEnd.getTime() - now.getTime())) {
          stats.live += await pushXpLiveActivity(s.userId, "league", leagueContentState(pos, tier, weekEnd.getTime(), now));
        }
      } catch (err) {
        stats.errors++;
        logger.warn("XpPush", `league push failed for ${s.userId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
}

/** Pro pass: revoke the ones that are over, warn 2 hours before, keep the Live Activity current. */
async function proPassStep(now: Date, cache: Cache, stats: XpTickStats): Promise<void> {
  for (const { doc, revoked } of await expireProPasses(now)) {
    try {
      const courses = await coursesMadeDuring(doc.userId, doc.startAtMs, doc.endAtMs);
      stats.live += await pushXpLiveActivity(doc.userId, "pro_pass", proPassContentState(doc.startAtMs, doc.endAtMs, courses, now), { end: true });
      if (!revoked) continue; // a real plan replaced the pass — their Pro day is not over
      const out = await sendXpPush({ userId: doc.userId, reason: NotificationReason.PRO_PASS_ENDED, copy: proPassEndedCopy({ courses }), key: doc._id, data: { courses }, now, cache });
      if (out.sent) stats.proPass++;
    } catch (err) {
      stats.errors++;
      logger.warn("XpPush", `pro pass end failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  for (const doc of await runningProPasses(now)) {
    try {
      const msLeft = doc.endAtMs - now.getTime();
      if (msLeft <= XP_PUSH_CONFIG.proPassLiveHours * MS_HOUR) {
        const courses = await coursesMadeDuring(doc.userId, doc.startAtMs, now.getTime());
        stats.live += await pushXpLiveActivity(doc.userId, "pro_pass", proPassContentState(doc.startAtMs, doc.endAtMs, courses, now));
      }
      if (msLeft <= XP_PUSH_CONFIG.proPassEndingHours * MS_HOUR && msLeft > 30 * 60_000 && !doc.endingPushAtMs) {
        const r = await loadRecipient(doc.userId, cache);
        const out = await sendXpPush({
          userId: doc.userId,
          recipient: r,
          reason: NotificationReason.PRO_PASS_ENDING,
          copy: proPassEndingCopy({ endsAtLocal: localClock(new Date(doc.endAtMs), r?.tz ?? "UTC"), hoursLeft: msLeft / MS_HOUR }),
          key: doc._id,
          data: { endsAt: new Date(doc.endAtMs).toISOString() },
          now,
        });
        if (out.sent) stats.proPass++;
        if (out.sent || out.skipped !== "quiet_hours") {
          await xpUpdate(XP_COLLECTIONS.proPasses, { _id: doc._id }, { $set: { endingPushAtMs: now.getTime() } });
        }
      }
    } catch (err) {
      stats.errors++;
    }
  }
}

/** Double XP that ran out since the last tick: end its Live Activity. */
async function doubleXpEndStep(now: Date, stats: XpTickStats): Promise<void> {
  const rows = await prisma.userPowerUp.findMany({
    where: { powerUpId: DOUBLE_XP_POWER_UP_ID, expiresAt: { gt: new Date(now.getTime() - 16 * 60_000), lte: now } },
    select: { userId: true, activatedAt: true, expiresAt: true },
    take: 500,
  });
  for (const row of rows) {
    stats.live += await pushXpLiveActivity(row.userId, "double_xp", doubleXpContentState(row.expiresAt.getTime(), now, row.activatedAt.getTime()), { end: true, dismissAfterSeconds: 60 });
  }
}

/** One nudge at most per user per tick: double XP unused, near a level with an unlock, coins. */
async function nudgeStep(now: Date, userIds: string[], cache: Cache, stats: XpTickStats): Promise<void> {
  if (userIds.length === 0) return;
  const freezePrice = SHOP_CONFIG.items.streak_freeze.price;
  const passPrice = SHOP_CONFIG.items.pro_pass_24h.price;
  const weekKey = leagueWeekKey(now);
  for (let i = 0; i < userIds.length; i += 500) {
    const chunk = userIds.slice(i, i + 500);
    const rows = await prisma.userProgress.findMany({
      where: { userId: { in: chunk } },
      select: { userId: true, currentXp: true, coins: true, currentStreak: true, streakFreezeCount: true },
    });
    for (const p of rows) {
      try {
        const r = await loadRecipient(p.userId, cache);
        if (!r || inXpQuietHours(r, now)) continue;
        const hour = localHour(now, r.tz);
        const xp = Number(p.currentXp ?? 0);
        const coins = Number(p.coins ?? 0);
        const streak = Number(p.currentStreak ?? 0);
        const base = { userId: p.userId, now, recipient: r };
        let out: DeliverResult | null = null;

        if (xp > 0 && hour >= XP_PUSH_CONFIG.doubleUnusedHourStart && hour < XP_PUSH_CONFIG.doubleUnusedHourEnd) {
          const daily = await getDailyState(p.userId, r.tz, now);
          if (!daily?.firstSessionAtMs) {
            out = await sendXpPush({ ...base, reason: NotificationReason.XP_DOUBLE_UNUSED, copy: doubleUnusedCopy(), key: localDayString(now, r.tz) });
          }
        }
        if (!out?.sent && hour >= 12 && hour < 20) {
          const info = levelFromXp(xp);
          const unlock = unlockAtLevel(info.level + 1);
          if (unlock && info.xpToNextLevel > 0 && info.xpToNextLevel <= XP_PUSH_CONFIG.nearLevelMaxGap) {
            out = await sendXpPush({
              ...base,
              reason: NotificationReason.XP_NEAR_LEVEL,
              copy: nearLevelCopy({ gap: info.xpToNextLevel, level: info.level + 1, unlock: unlock.name }),
              key: `level-${info.level + 1}`,
              data: { level: info.level + 1, unlock: unlock.key },
            });
          }
        }
        if (!out?.sent && hour >= 9 && hour < 20 && coins >= freezePrice && streak >= XP_PUSH_CONFIG.freezeNudgeMinStreak && Number(p.streakFreezeCount ?? 0) === 0) {
          out = await sendXpPush({ ...base, reason: NotificationReason.COINS_FREEZE_AFFORDABLE, copy: coinsFreezeCopy({ coins, streak }), key: weekKey, data: { itemId: "streak_freeze" } });
        }
        if (!out?.sent && hour >= 9 && hour < 20 && coins >= passPrice) {
          const last = await lastProPassStart(p.userId);
          const user = last && last > now.getTime() - 7 * MS_DAY ? null : await prisma.user.findUnique({ where: { id: p.userId } });
          if (user && !(await getUnifiedSubscriptionStatus(user as never)).isPro) {
            out = await sendXpPush({ ...base, reason: NotificationReason.COINS_PRO_PASS_AFFORDABLE, copy: coinsProPassCopy({ coins }), key: weekKey, data: { itemId: "pro_pass_24h" } });
          }
        }
        if (out?.sent) stats.nudges++;
      } catch (err) {
        stats.errors++;
      }
    }
  }
}

export async function runXpEconomyTick(now: Date = new Date(), ctx: { cache?: Cache; userIds?: string[] } = {}): Promise<XpTickStats> {
  const stats: XpTickStats = { weeksClosed: 0, results: 0, newWeek: 0, league: 0, proPass: 0, nudges: 0, live: 0, errors: 0 };
  const cache: Cache = ctx.cache ?? new Map();
  const step = async (name: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (err) {
      stats.errors++;
      logger.warn("XpPush", `${name} step failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  await step("rollover", async () => {
    const res = await finalizeDueWeeks(now);
    if (res.ran) stats.weeksClosed = res.cohorts;
  });
  await step("proPass", () => proPassStep(now, cache, stats));
  await step("monday", () => mondayPushes(now, cache, stats));
  await step("league", () => leagueTimedPushes(now, cache, stats));
  await step("doubleXpEnd", () => doubleXpEndStep(now, stats));
  await step("nudges", () => nudgeStep(now, ctx.userIds ?? [], cache, stats));
  return stats;
}

// ─── wiring ──────────────────────────────────────────────────────────────────

let wired = false;
/** Called once at boot (server.ts): hooks the award + streak events and joins the 15-minute tick. */
export function initXpEconomy(): void {
  if (wired) return;
  wired = true;
  setAfterAwardHook(({ effect, now }) => {
    if (effect && effect.passed.length > 0) {
      void notifyPassed(effect, now).catch((err) => logger.warn("XpPush", `passed push failed: ${err instanceof Error ? err.message : String(err)}`));
    }
  });
  setStreakMilestoneHook(({ userId, streak, coins, bonusPct, now }) => {
    void (async () => {
      const p = await prisma.userProgress.findUnique({ where: { userId }, select: { streakFreezeCount: true } }).catch(() => null);
      await sendXpPush({
        userId,
        reason: NotificationReason.STREAK_MILESTONE_COINS,
        copy: streakMilestoneCopy({ streak, coins, pct: bonusPct, hasFreeze: Number(p?.streakFreezeCount ?? 0) > 0 }),
        key: `streak-${streak}-${now.toISOString().slice(0, 10)}`,
        data: { streak, coins },
        now,
      });
    })().catch(() => undefined);
  });
  registerTickExtension("xpEconomy", async (now, ctx) => {
    const stats = await runXpEconomyTick(now, ctx);
    return stats.results + stats.newWeek + stats.league + stats.proPass + stats.nudges;
  });
}
