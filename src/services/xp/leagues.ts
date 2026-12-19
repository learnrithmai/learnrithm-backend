/**
 * Weekly leagues.
 *
 * Five tiers (Bronze → Diamond). Each week a user who earns XP is placed in a
 * cohort of up to 20 users of the same tier. Ranking is XP earned that week.
 * At the end of the week the top 3 go up a tier and the bottom 3 go down.
 *
 * Time rule: the week is Monday 00:00:00 UTC → next Monday 00:00:00 UTC for
 * everyone. A cohort therefore closes at one instant, whatever the members'
 * time zones are.
 *
 * Placement is lazy (first XP of the week). Closing a week is deterministic
 * from the member rows, so it is safe to run from the 15-minute tick and, for
 * one cohort, on demand when a member's first XP of the new week arrives
 * before the tick has got to it.
 */
import { excludedUserIds, isExcludedUser } from "@/services/xp/leaderboardExclusion";
import { randomUUID } from "crypto";
import prisma from "@/config/db/prisma";
import logger from "@/utils/chalkLogger";
import { LEAGUE_CONFIG } from "@/config/xpEconomy";
import {
  firstNameOf,
  LeagueOutcome,
  LeagueZone,
  leagueWeekEnd,
  leagueWeekKey,
  leagueZones,
  MAX_TIER,
  outcomeForRank,
  previousWeekKey,
  rankMembers,
  tierName,
  weekKeyToStart,
  weeksBetween,
  zoneForRank,
} from "@/services/xp/xpMath";
import { XP_COLLECTIONS, xpFind, xpFindAndModify, xpFindOne, xpInsert, xpUpdate } from "@/services/xp/xpStore";

// ─── documents ───────────────────────────────────────────────────────────────

export interface LeagueResult {
  weekKey: string;
  tier: number;
  rank: number;
  size: number;
  xp: number;
  outcome: LeagueOutcome;
  newTier: number;
  winnerName: string;
  winnerXp: number;
  /** How many places went up in that cohort. */
  promoteCount: number;
  /** XP short of the last promotion place (0 when promoted / nobody promoted). */
  gapToPromotion: number;
  finalizedAtMs: number;
}

export interface LeagueUserDoc {
  _id: string;
  tier: number;
  lastWeekKey: string | null;
  updatedAtMs: number;
  lastResult?: LeagueResult | null;
}

export interface LeagueMemberDoc {
  _id: string;
  userId: string;
  weekKey: string;
  tier: number;
  cohortId: string | null;
  weekXp: number;
  lastXpAtMs: number | null;
  joinedAtMs: number;
  firstName: string;
  final?: { rank: number; size: number; outcome: LeagueOutcome; newTier: number } | null;
}

interface CohortDoc {
  _id: string;
  weekKey: string;
  tier: number;
  size: number;
  createdAtMs: number;
}

interface WeekDoc {
  _id: string;
  status: "running" | "done";
  startedAtMs: number;
}

const memberId = (weekKey: string, userId: string) => `${weekKey}:${userId}`;

// ─── finalizing ──────────────────────────────────────────────────────────────

/** Close one cohort: final rank + outcome per member, tier moves, result stored. Idempotent. */
/** A cohort's members, without excluded (test) accounts. */
export async function visibleMembers(members: LeagueMemberDoc[]): Promise<LeagueMemberDoc[]> {
  const hidden = await excludedUserIds(members.map((m) => m.userId));
  return hidden.size ? members.filter((m) => !hidden.has(m.userId)) : members;
}

export async function finalizeCohort(cohortId: string, now: Date = new Date()): Promise<number> {
  const members = await visibleMembers(await xpFind<LeagueMemberDoc>(XP_COLLECTIONS.leagueMembers, { cohortId }, { limit: 200 }));
  if (members.length === 0) return 0;
  const ranked = rankMembers(members);
  const size = ranked.length;
  const tier = ranked[0].tier;
  const weekKey = ranked[0].weekKey;
  const winner = ranked[0];
  const { promote } = leagueZones(size, tier);
  const lastPromoted = ranked.filter((m) => m.rank <= promote && m.weekXp > 0).at(-1);

  for (const m of ranked) {
    const { outcome, newTier } = outcomeForRank(m.rank, size, tier, m.weekXp);
    if (!m.final) {
      await xpUpdate(XP_COLLECTIONS.leagueMembers, { _id: m._id }, { $set: { final: { rank: m.rank, size, outcome, newTier } } });
    }
    const result: LeagueResult = {
      weekKey,
      tier,
      rank: m.rank,
      size,
      xp: m.weekXp,
      outcome,
      newTier,
      winnerName: winner.firstName,
      winnerXp: winner.weekXp,
      promoteCount: promote,
      gapToPromotion: outcome === "promoted" || !lastPromoted ? 0 : Math.max(1, lastPromoted.weekXp - m.weekXp + 1),
      finalizedAtMs: now.getTime(),
    };
    // Only while this is still the user's latest week, and only once.
    await xpUpdate(
      XP_COLLECTIONS.leagueUsers,
      { _id: m.userId, lastWeekKey: weekKey, "lastResult.weekKey": { $ne: weekKey } },
      { $set: { tier: newTier, lastResult: result, updatedAtMs: now.getTime() } }
    );
  }
  return size;
}

/** Close a finished week (every cohort). A lock row stops two ticks walking it at once. */
export async function finalizeLeagueWeek(weekKey: string, now: Date = new Date()): Promise<{ ran: boolean; cohorts: number; members: number }> {
  const none = { ran: false, cohorts: 0, members: 0 };
  if (now.getTime() < weekKeyToStart(weekKey).getTime() + 7 * 86_400_000) return none; // still open
  const nowMs = now.getTime();
  const inserted = await xpInsert(XP_COLLECTIONS.leagueWeeks, { _id: weekKey, status: "running", startedAtMs: nowMs });
  if (!inserted) {
    const doc = await xpFindOne<WeekDoc>(XP_COLLECTIONS.leagueWeeks, { _id: weekKey });
    if (!doc || doc.status === "done") return none;
    if (doc.startedAtMs > nowMs - LEAGUE_CONFIG.rolloverLockMinutes * 60_000) return none;
    const taken = await xpFindAndModify<WeekDoc>(
      XP_COLLECTIONS.leagueWeeks,
      { _id: weekKey, status: "running", startedAtMs: doc.startedAtMs },
      { $set: { startedAtMs: nowMs } }
    );
    if (!taken) return none;
  }

  let cohorts = 0;
  let members = 0;
  let after = "";
  for (;;) {
    const page = await xpFind<CohortDoc>(XP_COLLECTIONS.leagueCohorts, { weekKey, _id: { $gt: after } }, { sort: { _id: 1 }, limit: 200 });
    if (page.length === 0) break;
    for (const c of page) {
      try {
        members += await finalizeCohort(c._id, now);
        cohorts++;
      } catch (err) {
        logger.warn("League", `finalizeCohort ${c._id} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    after = page[page.length - 1]._id;
    if (page.length < 200) break;
  }
  await xpUpdate(XP_COLLECTIONS.leagueWeeks, { _id: weekKey }, { $set: { status: "done", finishedAtMs: nowMs, cohorts, members } });
  return { ran: true, cohorts, members };
}

/** Close last week if the tick hasn't yet. */
export async function finalizeDueWeeks(now: Date = new Date()): Promise<{ ran: boolean; cohorts: number; members: number }> {
  return finalizeLeagueWeek(previousWeekKey(leagueWeekKey(now)), now);
}

// ─── placement ───────────────────────────────────────────────────────────────

async function claimCohortSeat(weekKey: string, tier: number, nowMs: number): Promise<string> {
  const seat = await xpFindAndModify<CohortDoc>(
    XP_COLLECTIONS.leagueCohorts,
    { weekKey, tier, size: { $lt: LEAGUE_CONFIG.cohortSize } },
    { $inc: { size: 1 } },
    { sort: { createdAtMs: 1 } }
  );
  if (seat) return seat._id;
  const id = `${weekKey}:${tier}:${randomUUID().slice(0, 8)}`;
  await xpInsert(XP_COLLECTIONS.leagueCohorts, { _id: id, weekKey, tier, size: 1, createdAtMs: nowMs });
  return id;
}

/** If the user's previous league week is over but not closed yet, close their cohort. */
async function settlePreviousWeek(userId: string, lu: LeagueUserDoc | null, weekKey: string, now: Date): Promise<LeagueUserDoc | null> {
  if (!lu?.lastWeekKey || lu.lastWeekKey >= weekKey || lu.lastResult?.weekKey === lu.lastWeekKey) return lu;
  const prev = await xpFindOne<LeagueMemberDoc>(XP_COLLECTIONS.leagueMembers, { _id: memberId(lu.lastWeekKey, userId) });
  if (!prev?.cohortId) return lu;
  await finalizeCohort(prev.cohortId, now);
  return xpFindOne<LeagueUserDoc>(XP_COLLECTIONS.leagueUsers, { _id: userId });
}

/** The user's member row for the current week, creating it (and a cohort seat) if needed. */
export async function ensureLeagueMembership(userId: string, now: Date = new Date()): Promise<LeagueMemberDoc | null> {
  // Test accounts stay out of leagues (no seat, no week XP, no pushes).
  if (await isExcludedUser(userId)) return null;
  const weekKey = leagueWeekKey(now);
  const nowMs = now.getTime();
  const _id = memberId(weekKey, userId);
  let member = await xpFindOne<LeagueMemberDoc>(XP_COLLECTIONS.leagueMembers, { _id });

  if (!member) {
    const lu = await settlePreviousWeek(userId, await xpFindOne<LeagueUserDoc>(XP_COLLECTIONS.leagueUsers, { _id: userId }), weekKey, now);
    let tier = Math.min(MAX_TIER, Math.max(0, Math.floor(lu?.tier ?? 0)));
    if (LEAGUE_CONFIG.inactiveWeekDemotion && lu?.lastWeekKey) {
      const missed = weeksBetween(lu.lastWeekKey, weekKey) - 1;
      if (missed > 0) tier = Math.max(0, tier - missed);
    }
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { name: true } }).catch(() => null);
    await xpInsert(XP_COLLECTIONS.leagueMembers, {
      _id,
      userId,
      weekKey,
      tier,
      cohortId: null,
      weekXp: 0,
      lastXpAtMs: null,
      joinedAtMs: nowMs,
      firstName: firstNameOf(user?.name),
      final: null,
    });
    member = await xpFindOne<LeagueMemberDoc>(XP_COLLECTIONS.leagueMembers, { _id });
    if (!member) return null;
    await xpUpdate(XP_COLLECTIONS.leagueUsers, { _id: userId }, { $set: { tier: member.tier, lastWeekKey: weekKey, updatedAtMs: nowMs } }, true);
  }

  if (!member.cohortId) {
    const cohortId = await claimCohortSeat(weekKey, member.tier, nowMs);
    const set = await xpUpdate(XP_COLLECTIONS.leagueMembers, { _id, cohortId: null }, { $set: { cohortId } });
    if (set === 0) {
      // Another request seated this member first: give our seat back.
      await xpUpdate(XP_COLLECTIONS.leagueCohorts, { _id: cohortId }, { $inc: { size: -1 } });
      member = (await xpFindOne<LeagueMemberDoc>(XP_COLLECTIONS.leagueMembers, { _id })) ?? member;
    } else {
      member = { ...member, cohortId };
    }
  }
  return member;
}

// ─── standings ───────────────────────────────────────────────────────────────

export interface Standing {
  userId: string;
  firstName: string;
  weekXp: number;
  lastXpAtMs: number | null;
  rank: number;
  zone: LeagueZone;
}

export function toStandings(members: Array<Pick<LeagueMemberDoc, "userId" | "firstName" | "weekXp" | "lastXpAtMs">>, tier: number): Standing[] {
  const ranked = rankMembers(members);
  return ranked.map((m) => ({
    userId: m.userId,
    firstName: m.firstName,
    weekXp: m.weekXp,
    lastXpAtMs: m.lastXpAtMs ?? null,
    rank: m.rank,
    zone: zoneForRank(m.rank, ranked.length, tier, m.weekXp),
  }));
}

export async function cohortStandings(cohortId: string, tier: number): Promise<Standing[]> {
  return toStandings(await visibleMembers(await xpFind<LeagueMemberDoc>(XP_COLLECTIONS.leagueMembers, { cohortId }, { limit: 200 })), tier);
}

export interface MyPosition {
  rank: number;
  size: number;
  weekXp: number;
  zone: LeagueZone;
  /** XP needed to pass the member directly above (0 when 1st). */
  gapToNext: number;
  nextName: string | null;
  /** XP needed to enter the promotion places (0 when in them, null when this tier has none). */
  gapToPromotion: number | null;
  /** First name of the member holding the last promotion place. */
  promotionName: string | null;
  /** XP needed to leave the drop zone (0 when safe). */
  gapToSafety: number;
  leaderName: string;
  leaderXp: number;
  /** XP needed to take 1st place (0 when 1st). */
  gapToLeader: number;
  /** When 1st: the runner-up and how far behind they are. */
  runnerUpName: string | null;
  leadOverRunnerUp: number;
}

/** Where `userId` stands in a ranked cohort. Pure. */
export function positionOf(standings: Standing[], userId: string, tier: number): MyPosition | null {
  const me = standings.find((s) => s.userId === userId);
  if (!me) return null;
  const size = standings.length;
  const { promote, relegate } = leagueZones(size, tier);
  const above = standings.find((s) => s.rank === me.rank - 1) ?? null;
  const leader = standings[0];
  const second = standings[1] ?? null;
  const lastPromo = promote > 0 ? standings.find((s) => s.rank === promote) ?? null : null;
  const lowestSafe = relegate > 0 ? standings.find((s) => s.rank === size - relegate) ?? null : null;
  return {
    rank: me.rank,
    size,
    weekXp: me.weekXp,
    zone: me.zone,
    gapToNext: above ? above.weekXp - me.weekXp + 1 : 0,
    nextName: above?.firstName ?? null,
    gapToPromotion: promote === 0 ? null : me.rank <= promote ? 0 : lastPromo ? lastPromo.weekXp - me.weekXp + 1 : 0,
    promotionName: lastPromo && lastPromo.userId !== userId ? lastPromo.firstName : null,
    gapToSafety: me.zone === "relegation" && lowestSafe ? lowestSafe.weekXp - me.weekXp + 1 : 0,
    leaderName: leader.firstName,
    leaderXp: leader.weekXp,
    gapToLeader: me.rank === 1 ? 0 : leader.weekXp - me.weekXp + 1,
    runnerUpName: me.rank === 1 && second ? second.firstName : null,
    leadOverRunnerUp: me.rank === 1 && second ? me.weekXp - second.weekXp : 0,
  };
}

// ─── recording XP ────────────────────────────────────────────────────────────

export interface PassedMember {
  userId: string;
  rankBefore: number;
  rankAfter: number;
  /** They were in the promotion places and no longer are. */
  lostPromotion: boolean;
}

export interface LeagueXpEffect {
  userId: string;
  weekKey: string;
  tier: number;
  cohortId: string;
  firstName: string;
  rankBefore: number | null;
  rankAfter: number;
  size: number;
  weekXp: number;
  standings: Standing[];
  passed: PassedMember[];
}

/** Which members did `userId` overtake going from `before` to `after`? Pure. */
export function membersPassed(before: Standing[], after: Standing[], userId: string): PassedMember[] {
  const meBefore = before.find((s) => s.userId === userId);
  const meAfter = after.find((s) => s.userId === userId);
  if (!meAfter) return [];
  const beforeBy = new Map(before.map((s) => [s.userId, s]));
  const out: PassedMember[] = [];
  for (const s of after) {
    if (s.userId === userId) continue;
    const b = beforeBy.get(s.userId);
    if (!b) continue;
    const wasAhead = !meBefore || b.rank < meBefore.rank;
    if (wasAhead && s.rank > meAfter.rank) {
      out.push({ userId: s.userId, rankBefore: b.rank, rankAfter: s.rank, lostPromotion: b.zone === "promotion" && s.zone !== "promotion" });
    }
  }
  return out.sort((a, b) => a.rankAfter - b.rankAfter);
}

/** Add `xp` to the user's week (placing them first if needed) and report who they passed. */
export async function recordLeagueXp(userId: string, xp: number, now: Date = new Date()): Promise<LeagueXpEffect | null> {
  if (!(xp > 0)) return null;
  const member = await ensureLeagueMembership(userId, now);
  if (!member?.cohortId) return null;
  const before = await cohortStandings(member.cohortId, member.tier);
  const updated = await xpFindAndModify<LeagueMemberDoc>(
    XP_COLLECTIONS.leagueMembers,
    { _id: member._id },
    { $inc: { weekXp: Math.floor(xp) }, $set: { lastXpAtMs: now.getTime() } }
  );
  if (!updated) return null;
  const rows = before.filter((s) => s.userId !== userId).map((s) => ({ userId: s.userId, firstName: s.firstName, weekXp: s.weekXp, lastXpAtMs: s.lastXpAtMs }));
  rows.push({ userId, firstName: updated.firstName, weekXp: updated.weekXp, lastXpAtMs: now.getTime() });
  const after = toStandings(rows, member.tier);
  const meBefore = before.find((s) => s.userId === userId) ?? null;
  const meAfter = after.find((s) => s.userId === userId)!;
  return {
    userId,
    weekKey: member.weekKey,
    tier: member.tier,
    cohortId: member.cohortId,
    firstName: updated.firstName,
    rankBefore: meBefore && meBefore.weekXp > 0 ? meBefore.rank : null,
    rankAfter: meAfter.rank,
    size: after.length,
    weekXp: updated.weekXp,
    standings: after,
    passed: membersPassed(before, after, userId),
  };
}

// ─── read model (GET /league, /user/progress) ────────────────────────────────

export interface LeagueView {
  week: { key: string; startsAt: string; endsAt: string; secondsLeft: number; timezone: "UTC" };
  joined: boolean;
  tier: { index: number; name: string; next: string | null; previous: string | null };
  cohort: null | {
    id: string;
    size: number;
    promoteCount: number;
    relegateCount: number;
    standings: Array<{ rank: number; firstName: string; weekXp: number; isMe: boolean; zone: LeagueZone }>;
  };
  me: null | MyPosition;
  lastWeek: null | (LeagueResult & { tierName: string; newTierName: string });
}

export async function getLeagueState(userId: string, now: Date = new Date()): Promise<{
  member: LeagueMemberDoc | null;
  user: LeagueUserDoc | null;
  standings: Standing[];
}> {
  const weekKey = leagueWeekKey(now);
  const [member, user] = await Promise.all([
    xpFindOne<LeagueMemberDoc>(XP_COLLECTIONS.leagueMembers, { _id: memberId(weekKey, userId) }),
    xpFindOne<LeagueUserDoc>(XP_COLLECTIONS.leagueUsers, { _id: userId }),
  ]);
  const standings = member?.cohortId ? await cohortStandings(member.cohortId, member.tier) : [];
  return { member, user, standings };
}

export async function getLeagueView(userId: string, now: Date = new Date()): Promise<LeagueView> {
  const weekKey = leagueWeekKey(now);
  const end = leagueWeekEnd(now);
  const state = await getLeagueState(userId, now);
  const { member, standings } = state;
  // Show last week's result even if the tick hasn't closed that week yet.
  const user = await settlePreviousWeek(userId, state.user, weekKey, now);

  const tier = member?.tier ?? Math.min(MAX_TIER, Math.max(0, Math.floor(user?.tier ?? 0)));
  const zones = leagueZones(standings.length, tier);
  const last = user?.lastResult ?? null;
  return {
    week: {
      key: weekKey,
      startsAt: weekKeyToStart(weekKey).toISOString(),
      endsAt: end.toISOString(),
      secondsLeft: Math.max(0, Math.floor((end.getTime() - now.getTime()) / 1000)),
      timezone: "UTC",
    },
    joined: Boolean(member?.cohortId),
    tier: { index: tier, name: tierName(tier), next: tier < MAX_TIER ? tierName(tier + 1) : null, previous: tier > 0 ? tierName(tier - 1) : null },
    cohort: member?.cohortId
      ? {
          id: member.cohortId,
          size: standings.length,
          promoteCount: zones.promote,
          relegateCount: zones.relegate,
          standings: standings.map((s) => ({ rank: s.rank, firstName: s.firstName, weekXp: s.weekXp, isMe: s.userId === userId, zone: s.zone })),
        }
      : null,
    me: member?.cohortId ? positionOf(standings, userId, tier) : null,
    lastWeek: last ? { ...last, tierName: tierName(last.tier), newTierName: tierName(last.newTier) } : null,
  };
}

export interface LeagueSummary {
  weekKey: string;
  joined: boolean;
  tier: number;
  tierName: string;
  rank: number | null;
  size: number | null;
  weekXp: number;
  zone: LeagueZone | null;
  secondsLeft: number;
}

export async function getLeagueSummary(userId: string, now: Date = new Date()): Promise<LeagueSummary> {
  const { member, user, standings } = await getLeagueState(userId, now);
  const tier = member?.tier ?? Math.min(MAX_TIER, Math.max(0, Math.floor(user?.tier ?? 0)));
  const me = standings.find((s) => s.userId === userId) ?? null;
  return {
    weekKey: leagueWeekKey(now),
    joined: Boolean(member?.cohortId),
    tier,
    tierName: tierName(tier),
    rank: me?.rank ?? null,
    size: member?.cohortId ? standings.length : null,
    weekXp: member?.weekXp ?? 0,
    zone: me?.zone ?? null,
    secondsLeft: Math.max(0, Math.floor((leagueWeekEnd(now).getTime() - now.getTime()) / 1000)),
  };
}
