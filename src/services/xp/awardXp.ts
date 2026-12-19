/**
 * awardXp — the ONE function every XP award goes through.
 *
 *   computeAward (services/xp/xpMath.ts) decides the amount;
 *   this module loads the state it needs, writes UserProgress + the ledger,
 *   and feeds the day counters and the weekly league.
 *
 * Ledger (XpEvent):
 *   - XP row:   source = the source's ledger name, sourceId = the caller's
 *               idempotency key, amount = +XP, balanceAfter = total XP,
 *               metadata.unit = "xp".
 *   - coin row: source = "coin_earn", sourceId = "<ledgerSource>:<sourceId>",
 *               amount = +coins, balanceAfter = coin balance,
 *               metadata.unit = "coins".
 * XP sums must exclude NON_XP_LEDGER_SOURCES (config/xpEconomy.ts).
 *
 * Idempotent per (userId, ledger source, sourceId). Inside a caller's
 * transaction pass `tx` so the progress update and ledger rows commit with it.
 *
 * Concurrency: the ledger lookup alone is not a guard (there is no unique
 * index on XpEvent), so two identical calls racing each other both paid.
 * Outside a transaction the key is now claimed first with an atomic insert
 * into `xp_award_claims` (_id = userId:ledgerSource:sourceId): only the
 * caller that inserts it pays. The claim is removed again when the award
 * pays nothing or fails, and a claim stuck "pending" (process died mid-award)
 * can be taken over after AWARD_CLAIM_STALE_MS. Inside a caller's transaction
 * the claim is skipped: two transactions paying the same key both update the
 * UserProgress row, so MongoDB aborts one with a write conflict and its retry
 * then finds the ledger row.
 */
import prisma from "@/config/db/prisma";
import logger from "@/utils/chalkLogger";
import {
  COIN_EARN_SOURCE,
  DOUBLE_XP_POWER_UP_ID,
  XP_ECONOMY,
  XP_SOURCES,
  XpSource,
  LevelUnlock,
} from "@/config/xpEconomy";
import { localDayString } from "@/utils/streakEngine";
import { newUserProgressCreate } from "@/utils/userProgressDefaults";
import { CoinBreakdown, computeAward, LevelChange, XpBreakdown } from "@/services/xp/xpMath";
import { XP_COLLECTIONS, xpDate, xpDelete, xpFindAndModify, xpFindOne, xpInsert, xpUpdate } from "@/services/xp/xpStore";
import { recordLeagueXp, LeagueXpEffect } from "@/services/xp/leagues";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any;

export interface AwardXpInput {
  userId: string;
  source: XpSource;
  /** Idempotency key, unique per user within the source's ledger name. */
  sourceId: string;
  /** Base XP before any multiplier. Defaults to the source's configured base. */
  baseXp?: number;
  difficulty?: string | null;
  /** 0–100. */
  accuracy?: number | null;
  /** Correct / wrong per question in answer order — pays the combo bonus. */
  answers?: Array<boolean | null | undefined> | null;
  /** Flat surprise XP on top (callers roll it with rollLuckyXp). */
  luckyXp?: number;
  /** Coins on top of the minted ones (streak milestones, placements). */
  bonusCoins?: number;
  meta?: Record<string, unknown>;
}

export interface AwardXpOptions {
  /** Caller's Prisma transaction client. */
  tx?: Db;
  now?: Date;
  /** The caller already checked the ledger for this key. */
  skipIdempotencyCheck?: boolean;
  /** Fresh values the caller already holds (saves a read). */
  progress?: { currentXp: unknown; coins?: unknown; currentStreak?: unknown } | null;
  timezone?: string | null;
  /** Streak to use for the bonus (e.g. the value AFTER today's advance). */
  streakDays?: number;
  /** Extra UserProgress fields to write in the same update (counters, streak). */
  extraProgressData?: Record<string, unknown>;
  /** With `tx`: collects the work to run after the commit (see runAwardTransaction). */
  effects?: AwardEffects;
}

export interface XpAwardResult {
  /** false when this key was already paid, or the amount came to nothing. */
  awarded: boolean;
  skipped: boolean;
  source: XpSource;
  sourceId: string;
  xp: number;
  coins: number;
  breakdown: XpBreakdown;
  coinsBreakdown: CoinBreakdown;
  level: LevelChange;
  /** Unlocks reached by this award (empty unless a level with one was crossed). */
  unlocks: LevelUnlock[];
  coinBalance: number;
  /** Was the day's first-session 2× used by this award? */
  firstSessionUsed: boolean;
  league: null | { tier: number; rank: number; rankBefore: number | null; size: number; weekXp: number };
}

const num = (v: unknown) => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

// ─── day state ───────────────────────────────────────────────────────────────

export interface XpDailyDoc {
  _id: string;
  userId: string;
  date: string;
  /** Multiplied XP before the cap, non-flat awards only (drives the soft cap). */
  rawXp: number;
  /** XP actually paid today, all sources. */
  xp: number;
  awards: number;
  firstSessionAtMs: number | null;
  firstSessionSource?: string | null;
}

const dailyId = (userId: string, date: string) => `${userId}:${date}`;

export async function getDailyState(userId: string, timezone: string | null | undefined, now: Date = new Date()): Promise<XpDailyDoc | null> {
  try {
    return await xpFindOne<XpDailyDoc>(XP_COLLECTIONS.daily, { _id: dailyId(userId, localDayString(now, timezone)) });
  } catch {
    return null;
  }
}

/** Atomic: only the first caller of the local day gets `true`. */
async function claimFirstSession(userId: string, date: string, source: string, nowMs: number): Promise<boolean> {
  try {
    const doc = await xpFindAndModify<XpDailyDoc>(
      XP_COLLECTIONS.daily,
      { _id: dailyId(userId, date), firstSessionAtMs: null },
      {
        $set: { firstSessionAtMs: nowMs, firstSessionSource: source },
        $setOnInsert: { userId, date, rawXp: 0, xp: 0, awards: 0, expiresAt: xpDate(nowMs + XP_ECONOMY.dailyDocRetentionDays * 86_400_000) },
      },
      { upsert: true }
    );
    return Boolean(doc);
  } catch {
    return false;
  }
}

async function releaseFirstSession(userId: string, date: string, nowMs: number): Promise<void> {
  await xpUpdate(XP_COLLECTIONS.daily, { _id: dailyId(userId, date), firstSessionAtMs: nowMs }, { $set: { firstSessionAtMs: null, firstSessionSource: null } }).catch(() => 0);
}

/** Is a double-XP power-up running for this user right now? Returns its end time. */
export async function activeDoubleXpUntil(userId: string, now: Date = new Date()): Promise<Date | null> {
  try {
    const row = await prisma.userPowerUp.findFirst({
      where: { userId, powerUpId: DOUBLE_XP_POWER_UP_ID, expiresAt: { gt: now } },
      orderBy: { expiresAt: "desc" },
      select: { expiresAt: true },
    });
    return row?.expiresAt ?? null;
  } catch {
    return null;
  }
}

// ─── award claims ────────────────────────────────────────────────────────────

const AWARD_CLAIM_STALE_MS = 10 * 60_000;
const claimId = (userId: string, ledgerSource: string, sourceId: string) => `${userId}:${ledgerSource}:${sourceId}`;

/**
 * Atomic: "claimed" for exactly one caller per key (or one taking over a stale
 * pending claim), "taken" for the rest. "unavailable" when the raw store
 * errors: the award then falls back to the ledger check alone, as before
 * claims existed, rather than failing.
 */
async function claimAward(id: string, userId: string): Promise<"claimed" | "taken" | "unavailable"> {
  const nowMs = Date.now();
  try {
    if (await xpInsert(XP_COLLECTIONS.awardClaims, { _id: id, userId, status: "pending", claimedAtMs: nowMs })) return "claimed";
    const taken = await xpFindAndModify(
      XP_COLLECTIONS.awardClaims,
      { _id: id, status: "pending", claimedAtMs: { $lt: nowMs - AWARD_CLAIM_STALE_MS } },
      { $set: { claimedAtMs: nowMs } }
    );
    return taken ? "claimed" : "taken";
  } catch (err) {
    logger.warn("XP", `award claim store unavailable for ${id}: ${err instanceof Error ? err.message : String(err)}`);
    return "unavailable";
  }
}

const settleClaim = (id: string) =>
  xpUpdate(XP_COLLECTIONS.awardClaims, { _id: id }, { $set: { status: "paid", paidAtMs: Date.now() } }).catch(() => 0);
const releaseClaim = (id: string) => xpDelete(XP_COLLECTIONS.awardClaims, { _id: id, status: "pending" }).catch(() => 0);

// ─── hooks (set by xpPushes to avoid an import cycle) ────────────────────────

type AfterAward = (args: { userId: string; result: XpAwardResult; effect: LeagueXpEffect | null; now: Date }) => void;
let afterAward: AfterAward | null = null;
export function setAfterAwardHook(fn: AfterAward | null): void {
  afterAward = fn;
}

// ─── the award ───────────────────────────────────────────────────────────────

function emptyResult(input: AwardXpInput, totalXp: number, coinBalance: number, skipped: boolean): XpAwardResult {
  const c = computeAward({ baseXp: 0, flat: true, totalXpBefore: totalXp });
  return {
    awarded: false,
    skipped,
    source: input.source,
    sourceId: input.sourceId,
    xp: 0,
    coins: 0,
    breakdown: c.breakdown,
    coinsBreakdown: c.coins,
    level: c.level,
    unlocks: [],
    coinBalance,
    firstSessionUsed: false,
    league: null,
  };
}

export async function awardXp(input: AwardXpInput, opts: AwardXpOptions = {}): Promise<XpAwardResult> {
  const rule = XP_SOURCES[input.source];
  if (!rule) throw new Error(`Unknown XP source: ${input.source}`);
  const db: Db = opts.tx ?? prisma;
  const now = opts.now ?? new Date();
  const nowMs = now.getTime();
  const { userId, sourceId } = input;
  const coinSourceId = `${rule.ledgerSource}:${sourceId}`;

  // ── state ──
  let timezone = opts.timezone;
  let progress = opts.progress ?? null;
  if (!progress) {
    progress = await db.userProgress.findUnique({ where: { userId }, select: { currentXp: true, coins: true, currentStreak: true } });
  }
  if (!progress || timezone === undefined) {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { timezone: true, email: true } }).catch(() => null);
    if (timezone === undefined) timezone = user?.timezone ?? null;
    if (!progress) {
      if (!user) return emptyResult(input, 0, 0, false);
      await db.userProgress.upsert({ where: { userId }, create: newUserProgressCreate(userId, user.email ?? "unknown@learnrithm.local", timezone), update: {} });
      progress = { currentXp: 0, coins: 0, currentStreak: 0 };
    }
  }
  const totalXpBefore = num(progress!.currentXp);
  const coinsBefore = num(progress!.coins);

  // ── idempotency ──
  // Claim first (outside a transaction), then look at the ledger: a key paid
  // before claims existed, or by a caller that died after writing, is found there.
  let claim = !opts.tx && !opts.skipIdempotencyCheck ? claimId(userId, rule.ledgerSource, sourceId) : null;
  const alreadyPaid = async () => {
    if (opts.extraProgressData) await db.userProgress.update({ where: { userId }, data: opts.extraProgressData });
    return emptyResult(input, totalXpBefore, coinsBefore, true);
  };
  if (claim) {
    const got = await claimAward(claim, userId);
    if (got === "taken") return alreadyPaid();
    if (got === "unavailable") claim = null;
  }
  if (!opts.skipIdempotencyCheck) {
    const prior = await db.xpEvent.findFirst({
      where: { userId, OR: [{ source: rule.ledgerSource, sourceId }, { source: COIN_EARN_SOURCE, sourceId: coinSourceId }] },
      select: { id: true },
    });
    if (prior) {
      if (claim) await settleClaim(claim);
      return alreadyPaid();
    }
  }
  try {
    const result = await payAward(input, opts, db, rule, { now, nowMs, coinSourceId, timezone: timezone ?? null, progress: progress!, totalXpBefore, coinsBefore });
    if (claim) await (result.awarded ? settleClaim(claim) : releaseClaim(claim));
    return result;
  } catch (err) {
    if (claim) await releaseClaim(claim);
    throw err;
  }
}

async function payAward(
  input: AwardXpInput,
  opts: AwardXpOptions,
  db: Db,
  rule: (typeof XP_SOURCES)[XpSource],
  st: {
    now: Date;
    nowMs: number;
    coinSourceId: string;
    timezone: string | null;
    progress: { currentXp: unknown; coins?: unknown; currentStreak?: unknown };
    totalXpBefore: number;
    coinsBefore: number;
  }
): Promise<XpAwardResult> {
  const { now, nowMs, coinSourceId, timezone, progress, totalXpBefore, coinsBefore } = st;
  const { userId, sourceId } = input;

  const baseXp = input.baseXp ?? rule.baseXp;
  const date = localDayString(now, timezone);
  const daily = rule.flat && !rule.softCapped ? null : await getDailyState(userId, timezone, now);
  const doubleUntil = rule.flat ? null : await activeDoubleXpUntil(userId, now);
  const firstSession =
    !rule.flat && rule.firstSession && baseXp > 0 && !daily?.firstSessionAtMs
      ? await claimFirstSession(userId, date, input.source, nowMs)
      : false;

  const computed = computeAward({
    baseXp,
    flat: rule.flat,
    softCapped: rule.softCapped,
    difficulty: input.difficulty,
    accuracy: input.accuracy,
    answers: input.answers,
    streakDays: opts.streakDays ?? num(progress!.currentStreak),
    firstSession,
    doubleXpActive: Boolean(doubleUntil),
    rawEarnedToday: num(daily?.rawXp),
    luckyXp: input.luckyXp,
    bonusCoins: input.bonusCoins,
    totalXpBefore,
  });
  const { xp } = computed;
  const coins = computed.coins.total;

  if (xp <= 0 && coins <= 0) {
    if (firstSession) await releaseFirstSession(userId, date, nowMs);
    if (opts.extraProgressData) await db.userProgress.update({ where: { userId }, data: opts.extraProgressData });
    return emptyResult(input, totalXpBefore, coinsBefore, false);
  }

  // ── write ──
  try {
    await db.userProgress.update({
      where: { userId },
      data: {
        ...(opts.extraProgressData ?? {}),
        currentXp: { increment: BigInt(xp) },
        coins: { increment: BigInt(coins) },
        currentLevel: BigInt(computed.level.after),
        nextLevelThreshold: BigInt(computed.level.nextLevelThreshold),
      },
    });
    if (xp > 0) {
      await db.xpEvent.create({
        data: {
          userId,
          source: rule.ledgerSource,
          sourceId,
          amount: BigInt(xp),
          balanceAfter: BigInt(computed.level.totalXp),
          metadata: {
            ...(input.meta ?? {}),
            unit: "xp",
            economySource: input.source,
            breakdown: computed.breakdown,
            leveledUp: computed.level.leveledUp,
            levelBefore: computed.level.before,
            levelAfter: computed.level.after,
            coinsMinted: coins,
          },
        },
      });
    }
    if (coins > 0) {
      await db.xpEvent.create({
        data: {
          userId,
          source: COIN_EARN_SOURCE,
          sourceId: coinSourceId,
          amount: BigInt(coins),
          balanceAfter: BigInt(coinsBefore + coins),
          metadata: { unit: "coins", reason: input.source, economySource: input.source, breakdown: computed.coins, ...(xp > 0 ? {} : input.meta ?? {}) },
        },
      });
    }
  } catch (err) {
    if (firstSession) await releaseFirstSession(userId, date, nowMs);
    throw err;
  }

  const result: XpAwardResult = {
    awarded: true,
    skipped: false,
    source: input.source,
    sourceId,
    xp,
    coins,
    breakdown: computed.breakdown,
    coinsBreakdown: computed.coins,
    level: computed.level,
    unlocks: computed.unlocks,
    coinBalance: coinsBefore + coins,
    firstSessionUsed: firstSession,
    league: null,
  };

  // ── counters + league + hook (never fail the award) ──
  // These live outside the database transaction. Inside a caller's
  // transaction they wait for its commit (opts.effects): run before it, an
  // aborted-then-retried transaction counted the same XP twice in the league
  // and the day's soft-cap counter, and an aborted one counted XP never paid.
  const bookkeeping = async () => {
    let effect: LeagueXpEffect | null = null;
    if (xp > 0) {
      try {
        await xpUpdate(
          XP_COLLECTIONS.daily,
          { _id: dailyId(userId, date) },
          {
            $inc: { rawXp: computed.rawForCap, xp, awards: 1 },
            $setOnInsert: { userId, date, firstSessionAtMs: null, expiresAt: xpDate(nowMs + XP_ECONOMY.dailyDocRetentionDays * 86_400_000) },
          },
          true
        );
        effect = await recordLeagueXp(userId, xp, now);
      } catch (err) {
        logger.warn("XP", `post-award bookkeeping failed for ${userId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (effect) result.league = { tier: effect.tier, rank: effect.rankAfter, rankBefore: effect.rankBefore, size: effect.size, weekXp: effect.weekXp };
    if (afterAward) {
      try {
        afterAward({ userId, result, effect, now });
      } catch {
        /* side effects never fail the award */
      }
    }
  };
  if (opts.tx && opts.effects) {
    opts.effects.afterCommit.push(bookkeeping);
    if (firstSession) opts.effects.onAbort.push(() => releaseFirstSession(userId, date, nowMs));
  } else {
    await bookkeeping();
  }
  return result;
}

// ─── transactions ────────────────────────────────────────────────────────────

/** Work an award inside a caller's transaction leaves for after the commit. */
export interface AwardEffects {
  afterCommit: Array<() => Promise<void>>;
  onAbort: Array<() => Promise<void>>;
}

/** Interactive-transaction window for award transactions (Prisma's default is 5s). */
export const AWARD_TX_DEFAULTS = { timeout: 30_000, maxWait: 15_000 } as const;

const isWriteConflict = (err: unknown) => (err as { code?: string })?.code === "P2034";

/**
 * prisma.$transaction for code that awards XP inside it: pass `effects` to
 * awardXp. A write conflict (another award / progress write on the same
 * UserProgress row at the same moment) is retried, as MongoDB asks, instead of
 * failing the request; the league / day counters and the award hook run once,
 * after the commit, and a first-session 2× claimed by an aborted attempt is
 * given back.
 */
export async function runAwardTransaction<T>(
  fn: (tx: Db, effects: AwardEffects) => Promise<T>,
  txOptions: { timeout?: number; maxWait?: number } = {},
  maxAttempts = 4
): Promise<T> {
  // Prisma's default interactive-transaction timeout is 5s. An award
  // transaction makes ~10 sequential round trips (result row, progress
  // upsert/read, daily state, first-session claim, ledger rows, progress
  // update), which in production regularly takes 5–7s: with the default every
  // live-quiz submit expired and answered 500. Every caller gets the long
  // window unless it asks otherwise.
  const options = { ...AWARD_TX_DEFAULTS, ...txOptions };
  for (let attempt = 1; ; attempt++) {
    const effects: AwardEffects = { afterCommit: [], onAbort: [] };
    let value: T;
    try {
      value = await prisma.$transaction((tx: Db) => fn(tx, effects), options);
    } catch (err) {
      for (const undo of effects.onAbort) await undo().catch(() => undefined);
      if (isWriteConflict(err) && attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 25 * attempt + Math.floor(Math.random() * 25)));
        continue;
      }
      throw err;
    }
    for (const run of effects.afterCommit) await run().catch(() => undefined);
    return value;
  }
}

/** awardXp that never throws — for fire-and-forget call sites. */
export async function awardXpSafe(input: AwardXpInput, opts: AwardXpOptions = {}): Promise<XpAwardResult | null> {
  try {
    return await awardXp(input, opts);
  } catch (err) {
    logger.warn("XP", `award ${input.source}/${input.sourceId} failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/**
 * Study sessions: one award per session (ledger source `study_session`,
 * sourceId = the session id — the same key the study module has always used).
 */
export function awardStudySessionXp(args: {
  userId: string;
  sessionId: string;
  /** Session XP after the study module's own pass / time-share scaling. */
  baseXp: number;
  /** 0–100, optional. Leave out when baseXp already reflects the score. */
  accuracy?: number;
  difficulty?: string;
  answers?: boolean[];
  meta?: Record<string, unknown>;
  now?: Date;
}): Promise<XpAwardResult> {
  return awardXp(
    {
      userId: args.userId,
      source: "study_session",
      sourceId: args.sessionId,
      baseXp: args.baseXp,
      accuracy: args.accuracy,
      difficulty: args.difficulty,
      answers: args.answers,
      meta: args.meta,
    },
    { now: args.now }
  );
}
