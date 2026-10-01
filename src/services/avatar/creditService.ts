/**
 * Avatar-tutor credit ledger. 1 credit = 1 minute of live tutor session.
 *
 * `UserCreditBalance.balance` is a cache; `CreditLedger` is append-only truth.
 * Consume uses a conditional updateMany (balance >= amount) so reservation is
 * atomic without a transaction — safe on MongoDB standalone and replica sets.
 */
import prisma from "@/config/db/prisma";
import logger from "@/utils/chalkLogger";

export type CreditType = "GRANT" | "PURCHASE" | "CONSUME" | "ADJUST";

export async function getBalance(userId: string): Promise<number> {
  const row = await prisma.userCreditBalance.findUnique({ where: { userId } });
  return row?.balance ?? 0;
}

export async function grantCredits(opts: {
  userId: string;
  amount: number;
  type: CreditType;
  reason?: string;
}): Promise<void> {
  const { userId, amount, type, reason } = opts;
  if (amount <= 0) throw new Error(`grantCredits: amount must be positive, got ${amount}`);

  let row: { balance: number };
  try {
    row = await prisma.userCreditBalance.upsert({
      where: { userId },
      create: { userId, balance: amount, lastGrantedAt: new Date() },
      update: { balance: { increment: amount } },
    });
  } catch (err) {
    // Two concurrent first-ever grants both take the `create` path; the loser
    // hits the userId unique constraint (P2002). Fall back to a plain increment
    // so a PAID grant (webhook pack path) is never silently dropped by the
    // caller's catch → 'processed'.
    if ((err as { code?: string })?.code !== "P2002") throw err;
    await prisma.userCreditBalance.updateMany({
      where: { userId },
      data: { balance: { increment: amount } },
    });
    const found = await prisma.userCreditBalance.findUnique({ where: { userId } });
    if (!found) throw err; // balance row vanished mid-race — surface the original error
    row = found;
  }

  await prisma.creditLedger.create({
    data: { userId, type, amount, balanceAfter: row.balance, reason: reason ?? null },
  });
  logger.info("credits", `${type} +${amount} for ${userId.slice(0, 8)}… → ${row.balance} (${reason ?? "no reason"})`);
}

export async function consumeCredits(opts: {
  userId: string;
  amount: number;
  reason: string;
}): Promise<{ consumed: true; balanceAfter: number } | { consumed: false }> {
  const { userId, amount, reason } = opts;
  if (amount <= 0) throw new Error(`consumeCredits: amount must be positive, got ${amount}`);

  const res = await prisma.userCreditBalance.updateMany({
    where: { userId, balance: { gte: amount } },
    data: { balance: { decrement: amount } },
  });
  if (res.count !== 1) return { consumed: false };

  const row = await prisma.userCreditBalance.findUnique({ where: { userId } });
  const balanceAfter = row?.balance ?? 0;
  await prisma.creditLedger.create({
    data: { userId, type: "CONSUME", amount: -amount, balanceAfter, reason },
  });
  return { consumed: true, balanceAfter };
}

/** True if the user already has a ledger entry of this type (e.g. one-time welcome). */
export async function hasLedgerEntry(userId: string, type: CreditType, reason?: string): Promise<boolean> {
  const row = await prisma.creditLedger.findFirst({
    where: reason ? { userId, type, reason } : { userId, type },
  });
  return row != null;
}

/**
 * The CONSUME row written at mint (`reason: "session:<uuid>"`) — the
 * AUTHORITATIVE record for settle: its `createdAt` is the session start and
 * `-amount` is the reservation. Settle never trusts client timestamps.
 */
export async function findReservation(userId: string, sessionId: string) {
  return prisma.creditLedger.findFirst({
    where: { userId, type: "CONSUME", reason: `session:${sessionId}` },
  });
}

/**
 * Store-refund clawback: Apple/Google refunded a credit pack, so those credits
 * must come back. If the user already spent them we cannot bill the user — the
 * balance floors at 0 and the shortfall is recorded as a `shortfall:N:…` ledger
 * row (auditable debt; auto-repayment on next top-up is a Phase 2 nicety).
 */
export async function clawbackCredits(opts: {
  userId: string;
  amount: number;
  reason: string;
}): Promise<{ removed: number; shortfall: number }> {
  const { userId, amount, reason } = opts;
  if (amount <= 0) throw new Error(`clawbackCredits: amount must be positive, got ${amount}`);

  const before = await getBalance(userId);
  const removed = Math.min(before, amount);
  const shortfall = amount - removed;

  if (removed > 0) {
    const res = await prisma.userCreditBalance.updateMany({
      where: { userId, balance: { gte: removed } },
      data: { balance: { decrement: removed } },
    });
    if (res.count !== 1) return clawbackCredits(opts); // retried once by recursion on race
  }
  const row = await prisma.userCreditBalance.findUnique({ where: { userId } });
  const balanceAfter = row?.balance ?? 0;

  await prisma.creditLedger.create({
    data: { userId, type: "ADJUST", amount: -removed, balanceAfter, reason: `clawback:${reason}` },
  });
  if (shortfall > 0) {
    await prisma.creditLedger.create({
      data: { userId, type: "ADJUST", amount: 0, balanceAfter, reason: `shortfall:${shortfall}:${reason}` },
    });
    logger.warning("credits", `refund shortfall ${shortfall} for ${userId.slice(0, 8)}… (${reason}) — credits already spent`);
  }
  return { removed, shortfall };
}
