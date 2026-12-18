/**
 * Live Activity payloads for the XP economy, sent through the existing APNs
 * sender. Server side only: the app starts the activity (ActivityKit) and
 * registers its push token with POST /notifications/live-activity-token
 * { activityId, pushToken, kind } where kind is "league" | "double_xp" |
 * "pro_pass"; the server then pushes `update` and `end` events.
 *
 * Content-state contract (all times are unix seconds):
 *
 *   league     { kind:"league", tier, tierName, rank, size, weekXp,
 *                zone:"promotion"|"safe"|"relegation",
 *                gapToNext, nextName, gapToPromotion, gapToSafety,
 *                passedBy: string|null, endsAt, updatedAt }
 *   double_xp  { kind:"double_xp", multiplier:2, startedAt, endsAt, updatedAt }
 *   pro_pass   { kind:"pro_pass", startedAt, endsAt, coursesMade: number|null, updatedAt }
 *
 * An `end` event carries the final state and a dismissal date.
 */
import { XP_ECONOMY, XP_PUSH_CONFIG } from "@/config/xpEconomy";
import { sendLiveActivityPush } from "@/services/notifications/apnsLiveActivity";
import { expireLiveActivityToken, findTokensForUserKind, LiveActivityKind } from "@/services/notifications/liveActivityTokens";
import type { LeagueView, MyPosition } from "@/services/xp/leagues";
import { tierName } from "@/services/xp/xpMath";

const sec = (ms: number) => Math.floor(ms / 1000);

export interface LeagueContentState {
  kind: "league";
  tier: number;
  tierName: string;
  rank: number;
  size: number;
  weekXp: number;
  zone: "promotion" | "safe" | "relegation";
  gapToNext: number;
  nextName: string | null;
  gapToPromotion: number | null;
  gapToSafety: number;
  passedBy: string | null;
  endsAt: number;
  updatedAt: number;
}

export function leagueContentState(pos: MyPosition, tier: number, weekEndMs: number, now: Date, passedBy: string | null = null): LeagueContentState {
  return {
    kind: "league",
    tier,
    tierName: tierName(tier),
    rank: pos.rank,
    size: pos.size,
    weekXp: pos.weekXp,
    zone: pos.zone,
    gapToNext: pos.gapToNext,
    nextName: pos.nextName,
    gapToPromotion: pos.gapToPromotion,
    gapToSafety: pos.gapToSafety,
    passedBy,
    endsAt: sec(weekEndMs),
    updatedAt: sec(now.getTime()),
  };
}

/** In the final hours, and either in a zone or within reach of promotion. */
export function leagueLiveEligible(pos: MyPosition | null, msLeft: number): boolean {
  if (!pos || msLeft <= 0 || msLeft > XP_PUSH_CONFIG.leagueLiveHours * 3_600_000) return false;
  if (pos.zone === "relegation" || pos.zone === "promotion") return true;
  return pos.gapToPromotion !== null && pos.gapToPromotion <= XP_PUSH_CONFIG.leagueLiveReachXp;
}

/** For GET /league: should the app start the league activity now, and with what state? */
export function leagueLiveActivityState(view: LeagueView, now: Date = new Date()): { eligible: boolean; startsAt: string; contentState: LeagueContentState | null } {
  const endMs = Date.parse(view.week.endsAt);
  const startsAt = new Date(endMs - XP_PUSH_CONFIG.leagueLiveHours * 3_600_000).toISOString();
  const eligible = leagueLiveEligible(view.me, endMs - now.getTime());
  return { eligible, startsAt, contentState: view.me && eligible ? leagueContentState(view.me, view.tier.index, endMs, now) : null };
}

export interface DoubleXpContentState {
  kind: "double_xp";
  multiplier: number;
  startedAt: number;
  endsAt: number;
  updatedAt: number;
}

export function doubleXpContentState(endsAtMs: number, now: Date, startedAtMs?: number): DoubleXpContentState {
  return { kind: "double_xp", multiplier: XP_ECONOMY.doubleXpMultiplier, startedAt: sec(startedAtMs ?? now.getTime()), endsAt: sec(endsAtMs), updatedAt: sec(now.getTime()) };
}

export interface ProPassContentState {
  kind: "pro_pass";
  startedAt: number;
  endsAt: number;
  coursesMade: number | null;
  updatedAt: number;
}

export function proPassContentState(startAtMs: number, endAtMs: number, coursesMade: number | null, now: Date): ProPassContentState {
  return { kind: "pro_pass", startedAt: sec(startAtMs), endsAt: sec(endAtMs), coursesMade, updatedAt: sec(now.getTime()) };
}

/** Push one state to every live token of that kind the user has registered. */
export async function pushXpLiveActivity(
  userId: string,
  kind: Extract<LiveActivityKind, "league" | "double_xp" | "pro_pass">,
  contentState: LeagueContentState | DoubleXpContentState | ProPassContentState,
  opts: { end?: boolean; dismissAfterSeconds?: number; alert?: { title: string; body: string } } = {}
): Promise<number> {
  const tokens = await findTokensForUserKind(userId, kind);
  let sent = 0;
  for (const t of tokens) {
    try {
      const res = await sendLiveActivityPush({
        pushToken: t.pushToken,
        event: opts.end ? "end" : "update",
        contentState: contentState as unknown as Record<string, unknown>,
        ...(opts.end ? { dismissalDate: sec(Date.now()) + (opts.dismissAfterSeconds ?? 900) } : {}),
        ...(opts.alert ? { alert: opts.alert, priority: 10 as const } : {}),
      });
      if (res.ok) sent++;
      if (res.tokenInvalid || opts.end) await expireLiveActivityToken(t._id);
    } catch {
      /* a failed update is not worth more than the next one */
    }
  }
  return sent;
}
