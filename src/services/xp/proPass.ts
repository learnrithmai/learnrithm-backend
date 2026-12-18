/**
 * 24-hour Pro pass, bought with coins.
 *
 * How it grants Pro: User.isPro = true with subscriptionExpiresAt = now + 24h
 * and the plan label SHOP_CONFIG.proPassPlan ("xp_pass_24h") on both plan
 * columns — the same columns every entitlement check already reads.
 *
 * Safety rules:
 *   - only for users who are NOT Pro by the unified check (RevenueCat, Polar,
 *     Paystack), and the write itself is conditional on the row still being
 *     non-Pro, so a purchase that lands in between is never overwritten;
 *   - a real purchase overwrites the pass columns (webhooks write them
 *     unconditionally), so a pass never shortens or replaces paid state;
 *   - the pass is revoked only by a write that is conditional on the plan
 *     label still being the pass label (expireProPasses, every 15 minutes),
 *     with the daily expiry sweep as the fallback — the label contains neither
 *     "lifetime" nor "promo", so the sweep does not treat it as protected;
 *   - a stale downgrade event from a payment provider does not end a running
 *     pass (holdsActiveXpProPass guards those writers).
 *   - at most one pass per rolling 7 days.
 */
import prisma from "@/config/db/prisma";
import logger from "@/utils/chalkLogger";
import { SHOP_CONFIG } from "@/config/xpEconomy";
import { getUnifiedSubscriptionStatus, holdsActiveXpProPass } from "@/utils/paymentUtils";

export { holdsActiveXpProPass };
import { XP_COLLECTIONS, xpFind, xpFindAndModify, xpFindOne, xpInsert, xpUpdate } from "@/services/xp/xpStore";

const MS_HOUR = 3_600_000;
const MS_DAY = 86_400_000;
const PASS = SHOP_CONFIG.proPassPlan;
const ROLLING_DAYS = SHOP_CONFIG.items.pro_pass_24h.rollingLimitDays ?? 7;

export interface ProPassDoc {
  _id: string;
  userId: string;
  startAtMs: number;
  endAtMs: number;
  endedAtMs: number | null;
  /** What the plan columns held before the pass, restored when it ends. */
  prior: { plan: string | null; subscriptionPlan: string | null; subscriptionStatus: string | null; subscriptionExpiresAt: string | null };
  endingPushAtMs?: number | null;
  /** How the pass ended: "expired" (we revoked it) or "replaced" (a real plan took over). */
  endReason?: string | null;
}

const rollingId = (userId: string) => `${userId}:pro_pass_24h:rolling`;

export async function activeProPass(userId: string, now: Date = new Date()): Promise<ProPassDoc | null> {
  try {
    const rows = await xpFind<ProPassDoc>(XP_COLLECTIONS.proPasses, { userId, endedAtMs: null, endAtMs: { $gt: now.getTime() } }, { sort: { startAtMs: -1 }, limit: 1 });
    return rows[0] ?? null;
  } catch {
    return null;
  }
}

export async function lastProPassStart(userId: string): Promise<number | null> {
  try {
    const doc = await xpFindOne<{ lastAtMs?: number }>(XP_COLLECTIONS.limits, { _id: rollingId(userId) });
    return doc?.lastAtMs ? Number(doc.lastAtMs) : null;
  } catch {
    return null;
  }
}

export type GrantResult =
  | { ok: true; doc: ProPassDoc }
  | { ok: false; code: "ALREADY_PRO" | "WEEKLY_LIMIT" | "USER_NOT_FOUND"; nextAvailableAt?: string };

export async function grantProPass(userId: string, now: Date = new Date()): Promise<GrantResult> {
  const nowMs = now.getTime();
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) return { ok: false, code: "USER_NOT_FOUND" };
  if ((await getUnifiedSubscriptionStatus(user as never)).isPro) return { ok: false, code: "ALREADY_PRO" };

  // One pass per rolling 7 days — atomic claim.
  const previous = await lastProPassStart(userId);
  const claim = await xpFindAndModify<{ lastAtMs: number }>(
    XP_COLLECTIONS.limits,
    { _id: rollingId(userId), lastAtMs: { $lte: nowMs - ROLLING_DAYS * MS_DAY } },
    { $set: { lastAtMs: nowMs, userId, itemId: "pro_pass_24h" } },
    { upsert: true }
  );
  if (!claim) {
    return { ok: false, code: "WEEKLY_LIMIT", nextAvailableAt: previous ? new Date(previous + ROLLING_DAYS * MS_DAY).toISOString() : undefined };
  }
  const release = () => xpUpdate(XP_COLLECTIONS.limits, { _id: rollingId(userId), lastAtMs: nowMs }, { $set: { lastAtMs: previous ?? 0 } }).catch(() => 0);

  const u = user as unknown as { plan?: string | null; subscriptionPlan?: string | null; subscriptionStatus?: string | null; subscriptionExpiresAt?: Date | null };
  // Read before the write: what the plan columns held, to put back when the pass ends.
  const prior: ProPassDoc["prior"] = {
    plan: u.plan ?? null,
    subscriptionPlan: u.subscriptionPlan === PASS ? null : u.subscriptionPlan ?? null,
    subscriptionStatus: u.subscriptionStatus ?? null,
    subscriptionExpiresAt: u.subscriptionExpiresAt ? new Date(u.subscriptionExpiresAt).toISOString() : null,
  };
  const endAt = new Date(nowMs + SHOP_CONFIG.proPassHours * MS_HOUR);
  let written = 0;
  try {
    // Conditional: only a row that is still not Pro (or whose old entitlement
    // has already lapsed) is touched. A null-expiry isPro row (lifetime) and a
    // paid row with a future expiry both fail this filter.
    const res = await prisma.user.updateMany({
      where: {
        id: userId,
        OR: [{ isPro: false }, { isPro: null }, { isPro: { isSet: false } }, { isPro: true, subscriptionExpiresAt: { lt: now } }],
      },
      data: { isPro: true, plan: PASS, subscriptionStatus: "active", subscriptionPlan: PASS, subscriptionExpiresAt: endAt },
    });
    written = res.count;
  } catch (err) {
    await release();
    throw err;
  }
  if (written === 0) {
    await release();
    return { ok: false, code: "ALREADY_PRO" };
  }

  const doc: ProPassDoc = {
    _id: `${userId}:${nowMs}`,
    userId,
    startAtMs: nowMs,
    endAtMs: endAt.getTime(),
    endedAtMs: null,
    prior,
    endingPushAtMs: null,
    endReason: null,
  };
  await xpInsert(XP_COLLECTIONS.proPasses, doc as unknown as Record<string, unknown>).catch((err) =>
    logger.warn("[ProPass] pass row not stored (the daily expiry sweep will still end it):", err instanceof Error ? err.message : String(err))
  );
  return { ok: true, doc };
}

export interface EndedPass {
  doc: ProPassDoc;
  /** false when a real plan had already replaced the pass (nothing was revoked). */
  revoked: boolean;
}

/**
 * End every pass whose 24 hours are up. The user row is only changed while its
 * plan label is still the pass label, so a subscription bought during the pass
 * is left exactly as the provider wrote it.
 */
export async function expireProPasses(now: Date = new Date()): Promise<EndedPass[]> {
  const nowMs = now.getTime();
  const due = await xpFind<ProPassDoc>(XP_COLLECTIONS.proPasses, { endedAtMs: null, endAtMs: { $lte: nowMs } }, { sort: { endAtMs: 1 }, limit: 500 });
  const out: EndedPass[] = [];
  for (const doc of due) {
    try {
      const res = await prisma.user.updateMany({
        where: { id: doc.userId, isPro: true, subscriptionPlan: PASS, subscriptionExpiresAt: { lte: now } },
        data: {
          isPro: false,
          plan: "free",
          subscriptionStatus: "expired",
          subscriptionPlan: doc.prior?.subscriptionPlan ?? null,
        },
      });
      const claimed = await xpFindAndModify<ProPassDoc>(
        XP_COLLECTIONS.proPasses,
        { _id: doc._id, endedAtMs: null },
        { $set: { endedAtMs: nowMs, endReason: res.count > 0 ? "expired" : "replaced" } }
      );
      if (claimed) out.push({ doc: claimed, revoked: res.count > 0 });
    } catch (err) {
      logger.warn("[ProPass] expire failed:", err instanceof Error ? err.message : String(err));
    }
  }
  return out;
}

/** Running passes (for the "2 hours left" push and the Live Activity). */
export async function runningProPasses(now: Date = new Date()): Promise<ProPassDoc[]> {
  return xpFind<ProPassDoc>(XP_COLLECTIONS.proPasses, { endedAtMs: null, endAtMs: { $gt: now.getTime() } }, { limit: 1000 });
}

/** Courses the user created while the pass ran — the one count we can really measure. */
export async function coursesMadeDuring(userId: string, fromMs: number, toMs: number): Promise<number | null> {
  try {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
    if (!user?.email) return null;
    return await prisma.course.count({ where: { userEmail: user.email, createdAt: { gte: new Date(fromMs), lte: new Date(toMs) } } });
  } catch {
    return null;
  }
}
