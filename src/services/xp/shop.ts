/**
 * Coin shop.
 *
 * A purchase is: idempotency row → purchase-limit claim → atomic coin debit
 * (conditional update: the balance can never go below zero, whatever races) →
 * the item's effect → ledger row. If the effect cannot be applied, the coins
 * are refunded and the limit claim is released.
 *
 * Coin spends are XpEvent rows with source "coin_spend", a negative amount in
 * COINS, balanceAfter = the coin balance, metadata.unit = "coins".
 */
import { createHash } from "crypto";
import prisma from "@/config/db/prisma";
import logger from "@/utils/chalkLogger";
import {
  COIN_SPEND_SOURCE,
  DOUBLE_XP_POWER_UP_ID,
  SHOP_CONFIG,
  ShopItemConfig,
  ShopItemId,
} from "@/config/xpEconomy";
import { STREAK_FREEZE_CAP, STREAK_RESTORE_WINDOW_HOURS } from "@/utils/streakEngine";
import { getUnifiedSubscriptionStatus } from "@/utils/paymentUtils";
import { leagueWeekKey } from "@/services/xp/xpMath";
import { isDuplicateKeyError, XP_COLLECTIONS, xpFindAndModify, xpFindOne, xpInsert, xpUpdate } from "@/services/xp/xpStore";
import { activeProPass, grantProPass, lastProPassStart, ProPassDoc } from "@/services/xp/proPass";

export class ShopError extends Error {
  constructor(public status: number, public code: string, message: string, public extra: Record<string, unknown> = {}) {
    super(message);
  }
}

const MS_DAY = 86_400_000;

// ─── bonus allowances (consulted by utils/usageUtils.ts) ─────────────────────

export interface BonusAllowance {
  bonusCourses: number;
  bonusQuizQuestions: number;
}

/** Extra free-tier allowance bought with coins. Never throws: a store error means "no bonus". */
export async function getBonusAllowance(userId: string): Promise<BonusAllowance> {
  try {
    const doc = await xpFindOne<{ bonusCourses?: number; bonusQuizQuestions?: number }>(XP_COLLECTIONS.allowances, { _id: userId });
    return {
      bonusCourses: Math.max(0, Math.floor(Number(doc?.bonusCourses ?? 0)) || 0),
      bonusQuizQuestions: Math.max(0, Math.floor(Number(doc?.bonusQuizQuestions ?? 0)) || 0),
    };
  } catch {
    return { bonusCourses: 0, bonusQuizQuestions: 0 };
  }
}

async function addAllowance(userId: string, field: "bonusCourses" | "bonusQuizQuestions", amount: number): Promise<void> {
  const n = await xpUpdate(XP_COLLECTIONS.allowances, { _id: userId }, { $inc: { [field]: amount }, $set: { updatedAtMs: Date.now() } }, true);
  if (n === 0) throw new Error("allowance not stored");
}

// ─── purchase limits ─────────────────────────────────────────────────────────

interface LimitDoc {
  _id: string;
  count: number;
  lastAtMs: number;
}

const weeklyLimitId = (userId: string, item: ShopItemId, now: Date) => `${userId}:${item}:${leagueWeekKey(now)}`;

async function purchasesThisWeek(userId: string, item: ShopItemId, now: Date): Promise<number> {
  const doc = await xpFindOne<LimitDoc>(XP_COLLECTIONS.limits, { _id: weeklyLimitId(userId, item, now) }).catch(() => null);
  return Number(doc?.count ?? 0);
}

/** Atomic: takes one of the week's purchases, or returns false when none are left. */
async function claimWeekly(userId: string, item: ShopItemConfig, now: Date): Promise<boolean> {
  if (item.weeklyLimit == null) return true;
  const doc = await xpFindAndModify<LimitDoc>(
    XP_COLLECTIONS.limits,
    { _id: weeklyLimitId(userId, item.id, now), count: { $lt: item.weeklyLimit } },
    { $inc: { count: 1 }, $set: { lastAtMs: now.getTime(), userId, itemId: item.id } },
    { upsert: true }
  );
  return Boolean(doc);
}

async function releaseWeekly(userId: string, item: ShopItemConfig, now: Date): Promise<void> {
  if (item.weeklyLimit == null) return;
  await xpUpdate(XP_COLLECTIONS.limits, { _id: weeklyLimitId(userId, item.id, now), count: { $gt: 0 } }, { $inc: { count: -1 } }).catch(() => 0);
}

// ─── coins ───────────────────────────────────────────────────────────────────

/** Conditional debit. Returns the balance after, or null when the user cannot afford it. */
export async function debitCoins(userId: string, amount: number): Promise<number | null> {
  const res = await prisma.userProgress.updateMany({
    where: { userId, coins: { gte: BigInt(amount) } },
    data: { coins: { decrement: BigInt(amount) } },
  });
  if (res.count === 0) return null;
  const row = await prisma.userProgress.findUnique({ where: { userId }, select: { coins: true } });
  return Number(row?.coins ?? 0);
}

async function refundCoins(userId: string, amount: number): Promise<void> {
  await prisma.userProgress.updateMany({ where: { userId }, data: { coins: { increment: BigInt(amount) } } });
}

// ─── catalogue ───────────────────────────────────────────────────────────────

interface ShopUserState {
  coins: number;
  isPro: boolean;
  streak: number;
  freezeCount: number;
  brokenStreak: number | null;
  brokenHoursAgo: number | null;
  pass: ProPassDoc | null;
  lastPassStartMs: number | null;
  doubleXpUntil: Date | null;
}

async function loadState(userId: string, now: Date): Promise<ShopUserState> {
  const [progress, user, pass, lastPassStartMs, powerUp] = await Promise.all([
    prisma.userProgress.findUnique({
      where: { userId },
      select: { coins: true, currentStreak: true, streakFreezeCount: true, lastBrokenStreak: true, streakBrokenAt: true },
    }),
    prisma.user.findUnique({ where: { id: userId } }),
    activeProPass(userId, now),
    lastProPassStart(userId),
    prisma.userPowerUp
      .findFirst({ where: { userId, powerUpId: DOUBLE_XP_POWER_UP_ID, expiresAt: { gt: now } }, orderBy: { expiresAt: "desc" }, select: { expiresAt: true } })
      .catch(() => null),
  ]);
  if (!user) throw new ShopError(404, "USER_NOT_FOUND", "User not found");
  const status = await getUnifiedSubscriptionStatus(user as never);
  const brokenAt = progress?.streakBrokenAt ? new Date(progress.streakBrokenAt) : null;
  return {
    coins: Number(progress?.coins ?? 0),
    isPro: status.isPro,
    streak: Number(progress?.currentStreak ?? 0),
    freezeCount: Number(progress?.streakFreezeCount ?? 0),
    brokenStreak: progress?.lastBrokenStreak != null ? Number(progress.lastBrokenStreak) : null,
    brokenHoursAgo: brokenAt ? (now.getTime() - brokenAt.getTime()) / 3_600_000 : null,
    pass,
    lastPassStartMs,
    doubleXpUntil: powerUp?.expiresAt ?? null,
  };
}

export interface ShopItemView {
  id: ShopItemId;
  name: string;
  description: string;
  price: number;
  canAfford: boolean;
  /** Can be bought right now (affordable, within limits, and it would do something). */
  available: boolean;
  /** Why not, when `available` is false. */
  unavailableReason: null | "INSUFFICIENT_COINS" | "WEEKLY_LIMIT" | "ALREADY_PRO" | "PASS_ACTIVE" | "FREEZE_CAP" | "NOTHING_TO_RESTORE";
  coinsShort: number;
  limit: null | { per: "week" | "rolling_7_days"; max: number; used: number; remaining: number; resetsAt: string | null };
  /** Item-specific state for the UI. */
  state: Record<string, unknown>;
}

function unavailable(item: ShopItemConfig, s: ShopUserState, used: number, now: Date): ShopItemView["unavailableReason"] {
  if (item.freeUsersOnly && s.isPro) return s.pass ? "PASS_ACTIVE" : "ALREADY_PRO";
  if (item.id === "streak_freeze" && s.freezeCount >= STREAK_FREEZE_CAP) return "FREEZE_CAP";
  if (item.id === "streak_restore" && (s.brokenStreak == null || s.brokenHoursAgo == null || s.brokenHoursAgo > STREAK_RESTORE_WINDOW_HOURS)) {
    return "NOTHING_TO_RESTORE";
  }
  if (item.weeklyLimit != null && used >= item.weeklyLimit) return "WEEKLY_LIMIT";
  if (item.rollingLimitDays != null && s.lastPassStartMs != null && s.lastPassStartMs > now.getTime() - item.rollingLimitDays * MS_DAY) return "WEEKLY_LIMIT";
  if (s.coins < item.price) return "INSUFFICIENT_COINS";
  return null;
}

export async function getShop(userId: string, now: Date = new Date()): Promise<{
  coins: number;
  isPro: boolean;
  proPass: null | { endsAt: string; secondsLeft: number };
  doubleXp: null | { endsAt: string; secondsLeft: number };
  items: ShopItemView[];
}> {
  const s = await loadState(userId, now);
  const weekEnd = new Date(new Date(`${leagueWeekKey(now)}T00:00:00Z`).getTime() + 7 * MS_DAY).toISOString();
  const items: ShopItemView[] = [];
  for (const item of Object.values(SHOP_CONFIG.items)) {
    const used = item.weeklyLimit != null ? await purchasesThisWeek(userId, item.id, now) : 0;
    const reason = unavailable(item, s, used, now);
    let limit: ShopItemView["limit"] = null;
    if (item.weeklyLimit != null) {
      limit = { per: "week", max: item.weeklyLimit, used, remaining: Math.max(0, item.weeklyLimit - used), resetsAt: weekEnd };
    } else if (item.rollingLimitDays != null) {
      const within = s.lastPassStartMs != null && s.lastPassStartMs > now.getTime() - item.rollingLimitDays * MS_DAY;
      limit = {
        per: "rolling_7_days",
        max: 1,
        used: within ? 1 : 0,
        remaining: within ? 0 : 1,
        resetsAt: within ? new Date(s.lastPassStartMs! + item.rollingLimitDays * MS_DAY).toISOString() : null,
      };
    }
    const state: Record<string, unknown> =
      item.id === "streak_freeze"
        ? { owned: s.freezeCount, cap: STREAK_FREEZE_CAP }
        : item.id === "streak_restore"
          ? { brokenStreak: s.brokenStreak, restoreWindowHours: STREAK_RESTORE_WINDOW_HOURS }
          : item.id === "double_xp_30"
            ? { minutes: SHOP_CONFIG.doubleXpMinutes, activeUntil: s.doubleXpUntil?.toISOString() ?? null }
            : item.id === "extra_course"
              ? { amount: SHOP_CONFIG.extraCourseAmount }
              : item.id === "extra_quiz_questions"
                ? { amount: SHOP_CONFIG.extraQuizQuestionsAmount }
                : { hours: SHOP_CONFIG.proPassHours, activeUntil: s.pass ? new Date(s.pass.endAtMs).toISOString() : null };
    items.push({
      id: item.id,
      name: item.name,
      description: item.description,
      price: item.price,
      canAfford: s.coins >= item.price,
      available: reason === null,
      unavailableReason: reason,
      coinsShort: Math.max(0, item.price - s.coins),
      limit,
      state,
    });
  }
  const left = (ms: number) => Math.max(0, Math.floor((ms - now.getTime()) / 1000));
  return {
    coins: s.coins,
    isPro: s.isPro,
    proPass: s.pass ? { endsAt: new Date(s.pass.endAtMs).toISOString(), secondsLeft: left(s.pass.endAtMs) } : null,
    doubleXp: s.doubleXpUntil ? { endsAt: s.doubleXpUntil.toISOString(), secondsLeft: left(s.doubleXpUntil.getTime()) } : null,
    items,
  };
}

// ─── effects ─────────────────────────────────────────────────────────────────

/**
 * Start (or extend) the double-XP window. Returns when it ends.
 *
 * Atomic: the window's end lives in `xp_double_xp` (_id = userId) and every
 * purchase extends it with one findAndModify (end = max(end, now) + 30 min),
 * so purchases that land together add up instead of each one reading the
 * same running row and writing the same "old end + 30 min" (three racing
 * purchases used to give 30 minutes, not 90). The UserPowerUp row the rest of
 * the app reads is then moved forward to that end, never back: one row per
 * window, with an id derived from the window start so racing creators insert
 * the same row once.
 */
export async function activateDoubleXp(userId: string, now: Date): Promise<Date> {
  const addMs = SHOP_CONFIG.doubleXpMinutes * 60_000;
  const nowMs = now.getTime();
  const running = await prisma.userPowerUp.findFirst({
    where: { userId, powerUpId: DOUBLE_XP_POWER_UP_ID, expiresAt: { gt: now } },
    orderBy: { expiresAt: "desc" },
  });
  // A row written before this store existed still counts as the running window.
  const floorMs = Math.max(nowMs, running?.expiresAt.getTime() ?? 0);
  const old = { $max: [{ $ifNull: ["$untilMs", 0] }, floorMs] };
  const doc = await xpFindAndModify<{ untilMs: number; windowStartMs: number }>(
    XP_COLLECTIONS.doubleXp,
    { _id: userId },
    [
      {
        $set: {
          windowStartMs: {
            $cond: [{ $gt: [{ $ifNull: ["$untilMs", 0] }, nowMs] }, "$windowStartMs", running ? running.activatedAt.getTime() : nowMs],
          },
          untilMs: { $add: [old, addMs] },
          updatedAtMs: nowMs,
        },
      },
    ],
    { upsert: true }
  );
  if (!doc) throw new Error("double XP window not stored");
  const until = new Date(Number(doc.untilMs));

  if (running) {
    await prisma.userPowerUp.updateMany({ where: { id: running.id, expiresAt: { lt: until } }, data: { expiresAt: until } });
    return until;
  }
  const rowId = createHash("sha1").update(`${userId}:${DOUBLE_XP_POWER_UP_ID}:${doc.windowStartMs}`).digest("hex").slice(0, 24);
  try {
    await prisma.userPowerUp.create({
      data: { id: rowId, userId, powerUpId: DOUBLE_XP_POWER_UP_ID, activatedAt: new Date(Number(doc.windowStartMs)), expiresAt: until, consumed: false, usesRemaining: BigInt(0) },
    });
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code !== "P2002" && !isDuplicateKeyError(err)) throw err;
    // Another purchase in this window created the row first.
    await prisma.userPowerUp.updateMany({ where: { id: rowId, expiresAt: { lt: until } }, data: { expiresAt: until } });
  }
  return until;
}

async function applyEffect(userId: string, item: ShopItemConfig, now: Date): Promise<Record<string, unknown>> {
  switch (item.id) {
    case "streak_freeze": {
      const res = await prisma.userProgress.updateMany({
        where: { userId, streakFreezeCount: { lt: STREAK_FREEZE_CAP } },
        data: { streakFreezeCount: { increment: 1 } },
      });
      if (res.count === 0) throw new ShopError(400, "FREEZE_CAP", `You already hold ${STREAK_FREEZE_CAP} streak freezes`, { cap: STREAK_FREEZE_CAP });
      const row = await prisma.userProgress.findUnique({ where: { userId }, select: { streakFreezeCount: true } });
      return { streakFreezeCount: Number(row?.streakFreezeCount ?? 0), cap: STREAK_FREEZE_CAP };
    }
    case "streak_restore": {
      const p = await prisma.userProgress.findUnique({ where: { userId }, select: { streakBrokenAt: true, lastBrokenStreak: true, maxStreak: true } });
      const brokenAt = p?.streakBrokenAt ? new Date(p.streakBrokenAt) : null;
      if (!p || !brokenAt || p.lastBrokenStreak == null || (now.getTime() - brokenAt.getTime()) / 3_600_000 > STREAK_RESTORE_WINDOW_HOURS) {
        throw new ShopError(400, "NOTHING_TO_RESTORE", "No broken streak to restore");
      }
      const restored = Number(p.lastBrokenStreak);
      const res = await prisma.userProgress.updateMany({
        where: { userId, streakBrokenAt: p.streakBrokenAt },
        data: {
          currentStreak: BigInt(restored),
          maxStreak: BigInt(Math.max(Number(p.maxStreak ?? 0), restored)),
          streakBrokenAt: null,
          lastBrokenStreak: null,
        },
      });
      if (res.count === 0) throw new ShopError(400, "NOTHING_TO_RESTORE", "No broken streak to restore");
      return { currentStreak: restored };
    }
    case "double_xp_30": {
      const until = await activateDoubleXp(userId, now);
      return { doubleXp: { endsAt: until.toISOString(), secondsLeft: Math.floor((until.getTime() - now.getTime()) / 1000), multiplier: 2 } };
    }
    case "extra_course": {
      await addAllowance(userId, "bonusCourses", SHOP_CONFIG.extraCourseAmount);
      return { allowance: await getBonusAllowance(userId) };
    }
    case "extra_quiz_questions": {
      await addAllowance(userId, "bonusQuizQuestions", SHOP_CONFIG.extraQuizQuestionsAmount);
      return { allowance: await getBonusAllowance(userId) };
    }
    case "pro_pass_24h": {
      const pass = await grantProPass(userId, now);
      if (!pass.ok) {
        throw new ShopError(
          409,
          pass.code,
          pass.code === "WEEKLY_LIMIT" ? "You can buy one Pro pass every 7 days" : "You already have Pro",
          pass.nextAvailableAt ? { nextAvailableAt: pass.nextAvailableAt } : {}
        );
      }
      return { proPass: { endsAt: new Date(pass.doc.endAtMs).toISOString(), secondsLeft: Math.floor((pass.doc.endAtMs - now.getTime()) / 1000) } };
    }
    default:
      throw new ShopError(400, "UNKNOWN_ITEM", "Unknown shop item");
  }
}

// ─── purchase ────────────────────────────────────────────────────────────────

export interface PurchaseResult {
  purchaseId: string;
  itemId: ShopItemId;
  price: number;
  coins: number;
  /** true when this idempotency key had already been processed. */
  replayed: boolean;
  effect: Record<string, unknown>;
}

interface PurchaseDoc {
  _id: string;
  userId: string;
  itemId: ShopItemId;
  price: number;
  status: "pending" | "completed" | "failed";
  createdAtMs: number;
  coinsAfter?: number;
  effect?: Record<string, unknown>;
  error?: { status: number; code: string; message: string; extra?: Record<string, unknown> };
}

export async function purchaseItem(userId: string, itemId: string, idempotencyKey: string, now: Date = new Date()): Promise<PurchaseResult> {
  const item = (SHOP_CONFIG.items as Record<string, ShopItemConfig | undefined>)[itemId];
  if (!item) throw new ShopError(400, "UNKNOWN_ITEM", "Unknown shop item");
  if (!idempotencyKey || idempotencyKey.length > 128) throw new ShopError(400, "INVALID_IDEMPOTENCY_KEY", "idempotencyKey is required (max 128 characters)");

  const purchaseId = `${userId}:${idempotencyKey}`;
  const fresh = await xpInsert(XP_COLLECTIONS.purchases, { _id: purchaseId, userId, itemId: item.id, price: item.price, status: "pending", createdAtMs: now.getTime() });
  if (!fresh) {
    const prior = await xpFindOne<PurchaseDoc>(XP_COLLECTIONS.purchases, { _id: purchaseId });
    if (prior?.status === "completed") {
      return { purchaseId, itemId: prior.itemId, price: prior.price, coins: Number(prior.coinsAfter ?? 0), replayed: true, effect: prior.effect ?? {} };
    }
    if (prior?.status === "failed" && prior.error) throw new ShopError(prior.error.status, prior.error.code, prior.error.message, prior.error.extra ?? {});
    throw new ShopError(409, "PURCHASE_IN_PROGRESS", "This purchase is already being processed");
  }

  const fail = async (err: ShopError): Promise<never> => {
    await xpUpdate(XP_COLLECTIONS.purchases, { _id: purchaseId }, { $set: { status: "failed", error: { status: err.status, code: err.code, message: err.message, extra: err.extra } } }).catch(() => 0);
    throw err;
  };

  if (item.freeUsersOnly) {
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) return fail(new ShopError(404, "USER_NOT_FOUND", "User not found"));
    if ((await getUnifiedSubscriptionStatus(user as never)).isPro) return fail(new ShopError(409, "ALREADY_PRO", "You already have Pro"));
  }
  if (!(await claimWeekly(userId, item, now))) {
    // Purchases still in flight hold weekly slots too. When the user cannot
    // afford the item anyway, that is the more accurate answer.
    const row = await prisma.userProgress.findUnique({ where: { userId }, select: { coins: true } }).catch(() => null);
    if (row && Number(row.coins ?? 0) < item.price) {
      return fail(new ShopError(400, "INSUFFICIENT_COINS", "Not enough coins", { balance: Number(row.coins ?? 0), price: item.price }));
    }
    return fail(new ShopError(409, "WEEKLY_LIMIT", `You can buy this ${item.weeklyLimit} time${item.weeklyLimit === 1 ? "" : "s"} a week`, { max: item.weeklyLimit }));
  }

  const coinsAfter = await debitCoins(userId, item.price);
  if (coinsAfter === null) {
    await releaseWeekly(userId, item, now);
    const row = await prisma.userProgress.findUnique({ where: { userId }, select: { coins: true } });
    return fail(new ShopError(400, "INSUFFICIENT_COINS", "Not enough coins", { balance: Number(row?.coins ?? 0), price: item.price }));
  }

  let effect: Record<string, unknown>;
  try {
    effect = await applyEffect(userId, item, now);
  } catch (err) {
    await refundCoins(userId, item.price);
    await releaseWeekly(userId, item, now);
    if (err instanceof ShopError) return fail(err);
    logger.error("[Shop] effect failed, coins refunded:", err instanceof Error ? err.message : String(err));
    return fail(new ShopError(500, "PURCHASE_FAILED", "The purchase could not be completed. Your coins were not spent."));
  }

  await prisma.xpEvent
    .create({
      data: {
        userId,
        source: COIN_SPEND_SOURCE,
        sourceId: `shop:${idempotencyKey}`,
        amount: BigInt(-item.price),
        balanceAfter: BigInt(coinsAfter),
        metadata: { unit: "coins", reason: "shop_purchase", itemId: item.id, price: item.price, purchaseId },
      },
    })
    .catch((err: unknown) => logger.warn("[Shop] ledger row failed:", err instanceof Error ? err.message : String(err)));
  await xpUpdate(XP_COLLECTIONS.purchases, { _id: purchaseId }, { $set: { status: "completed", coinsAfter, effect, completedAtMs: Date.now() } }).catch(() => 0);

  return { purchaseId, itemId: item.id, price: item.price, coins: coinsAfter, replayed: false, effect };
}
