/**
 * /credits — credit-pack purchase flow (Paystack one-off charges).
 *
 * Ported from the web app's /api/credits/pack/{checkout,verify} when the web
 * Prisma client's Accelerate account was retired by Prisma (P6003
 * accelerateRetired) — the web routes are now thin proxies to these endpoints
 * and all CreditPackPurchase / CreditLedger / UserCreditBalance writes happen
 * here, backend-owned.
 *
 * Flow (unchanged from the web original):
 *   checkout: auth → catalog validation → Paystack initializeTransaction
 *             (explicit callback_url → web success page) → pending
 *             CreditPackPurchase row → { authorization_url }
 *   verify:   Paystack verify → guards (purpose / owner / amount) →
 *             idempotent grant (ledger `paystack:<reference>` dedupe) →
 *             row "granted" → reconcile stale pending rows (cap 10) so a
 *             lost callback still lands credits.
 *
 * Grant invariants (mirrors services/avatar/creditService.ts):
 * - UserCreditBalance.balance is a cache; CreditLedger is append-only truth.
 * - Duplicate-grant protection is the ledger reason dedupe.
 * - First-ever-grant race (P2002) falls back to a plain increment.
 */
import { Router, Request, Response } from 'express';
import { ENV } from '@/validations/envSchema';
import { asyncWrapper } from '@/middleware/asyncWrapper';
import prisma from '@/config/db/prisma';
import log from '@/utils/chalkLogger';
import { paystackService } from '@/utils/paystackUtils';
import { getBalance, grantCredits } from '@/services/avatar/creditService';

const router = Router();

const PACK_PURPOSE = 'credit_pack';
const PURCHASE_TYPE = 'PURCHASE';
const RECONCILE_CAP = 10;
const LEDGER_REASON_PREFIX = 'paystack:';

// ── Catalog (deploy-time env, same JSON contract as the web) ────────────────

interface CreditPack {
  credits: number;
  priceNaira: number;
  priceKobo: number;
}

/** Tolerant parse — unset/malformed input degrades to [], never throws. */
function getCreditPacks(): CreditPack[] {
  const raw = process.env.NEXT_PUBLIC_CREDIT_PACKS;
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const packs: CreditPack[] = [];
  for (const entry of parsed) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { credits, priceNaira } = entry as { credits?: unknown; priceNaira?: unknown };
    if (typeof credits !== 'number' || !Number.isInteger(credits) || credits <= 0) continue;
    if (typeof priceNaira !== 'number' || !Number.isFinite(priceNaira) || priceNaira < 0) continue;
    packs.push({ credits, priceNaira, priceKobo: priceNaira * 100 });
  }
  return packs;
}

function findPack(credits: number): CreditPack | null {
  return getCreditPacks().find((p) => p.credits === credits) ?? null;
}

function makePackReference(userId: string): string {
  return `crpack_${userId.slice(-6)}_${Date.now()}`;
}

// ── Pending-row helpers ─────────────────────────────────────────────────────

async function setPurchaseStatus(reference: string, status: 'granted' | 'failed'): Promise<void> {
  await prisma.creditPackPurchase.updateMany({
    where: { reference },
    data: status === 'granted' ? { status, grantedAt: new Date() } : { status },
  });
}

async function findPendingPurchases(
  userId: string
): Promise<{ reference: string; credits: number; amountKobo: number }[]> {
  const rows = await prisma.creditPackPurchase.findMany({
    where: { userId, status: 'pending' },
    orderBy: { createdAt: 'asc' },
  });
  return rows.map((row) => ({
    reference: row.reference,
    credits: row.credits,
    amountKobo: row.amountKobo,
  }));
}

// ── Verify + grant ──────────────────────────────────────────────────────────

interface PackMetadata {
  userId?: string;
  credits?: number;
  purpose?: string;
}

type VerifyOutcome =
  | { kind: 'paid'; credits: number; amountNaira: number; balance: number }
  | { kind: 'not_paid'; message: string };

/**
 * Verify one reference and grant its credits (idempotent via the ledger
 * `paystack:<reference>` dedupe). Throws on tampered payloads; returns
 * not_paid for a real transaction that did not go through.
 */
async function verifyAndGrant(reference: string, userId: string): Promise<VerifyOutcome> {
  let verification: Awaited<ReturnType<typeof paystackService.verifyTransaction>>;
  try {
    verification = await paystackService.verifyTransaction(reference);
  } catch (error) {
    log.warn('[credits] Paystack verify transport failure:', (error as Error).message);
    throw error;
  }

  const data = verification?.data;
  if (!verification?.status || !data || data.status !== 'success') {
    await setPurchaseStatus(reference, 'failed');
    return { kind: 'not_paid', message: verification?.message || 'Payment was not completed' };
  }

  const metadata: PackMetadata = (data.metadata as PackMetadata | undefined) ?? {};

  if (metadata.purpose !== PACK_PURPOSE) {
    throw Object.assign(new Error('This payment is not a credit pack purchase'), { status: 403 });
  }
  if (metadata.userId !== userId) {
    throw Object.assign(new Error('This payment belongs to a different account'), { status: 403 });
  }
  const pack = findPack(Number(metadata.credits));
  if (!pack || data.amount !== pack.priceKobo) {
    throw Object.assign(new Error('Payment amount does not match any credit pack'), { status: 400 });
  }

  // Idempotent grant: ledger reason dedupe, then balance + ledger append.
  const reason = `${LEDGER_REASON_PREFIX}${reference}`;
  const existing = await prisma.creditLedger.findFirst({
    where: { userId, type: PURCHASE_TYPE, reason },
  });
  let balance: number;
  if (existing) {
    balance = await getBalance(userId);
  } else {
    await grantCredits({ userId, amount: pack.credits, type: PURCHASE_TYPE, reason });
    balance = await getBalance(userId);
  }
  await setPurchaseStatus(reference, 'granted');

  return { kind: 'paid', credits: pack.credits, amountNaira: pack.priceNaira, balance };
}

/** Reconcile stale pending rows (lost callback / closed tab) — best-effort. */
async function reconcilePendingPurchases(userId: string): Promise<void> {
  let pending: Awaited<ReturnType<typeof findPendingPurchases>>;
  try {
    pending = await findPendingPurchases(userId);
  } catch {
    return;
  }
  for (const row of pending.slice(0, RECONCILE_CAP)) {
    try {
      await verifyAndGrant(row.reference, userId);
    } catch {
      try {
        await setPurchaseStatus(row.reference, 'failed');
      } catch {
        /* ignore */
      }
    }
  }
}

// ── Routes ──────────────────────────────────────────────────────────────────

/**
 * POST /credits/pack/checkout — start a Paystack ONE-OFF credit-pack purchase.
 * Body: { credits: number }. Returns { success, authorization_url, reference }.
 */
router.post(
  '/pack/checkout',
  asyncWrapper(async (req: Request, res: Response) => {
    const user = req.user as { id: string; email: string };
    const userId = user.id;

    const body = (req.body ?? {}) as { credits?: unknown };
    if (typeof body.credits !== 'number') {
      res.status(400).json({ success: false, error: 'credits is required' });
      return;
    }
    const pack = findPack(body.credits);
    if (!pack) {
      res.status(400).json({ success: false, error: 'Invalid credit pack' });
      return;
    }

    const reference = makePackReference(userId);
    const clientUrl = ENV.CLIENT_URL || 'https://app.learnrithm.com';

    const init = await paystackService.initializeTransaction({
      email: user.email,
      amount: pack.priceKobo,
      reference,
      callback_url: `${clientUrl}/payment/credits/success?reference=${reference}`,
      metadata: {
        userId,
        credits: pack.credits,
        purpose: PACK_PURPOSE,
      },
    });
    if (!init?.status || !init.data?.authorization_url) {
      log.error('[credits] Paystack initialize returned no authorization_url');
      res.status(502).json({ success: false, error: 'Payment initialization failed' });
      return;
    }

    // Persist the pending purchase — only after a successful initialize.
    // The verify route reconciles stale pending rows, so payments whose
    // callback was lost still land credits on the user's next verify.
    await prisma.creditPackPurchase.create({
      data: {
        userId,
        reference,
        credits: pack.credits,
        amountKobo: pack.priceKobo,
        status: 'pending',
      },
    });

    res.status(200).json({
      success: true,
      authorization_url: init.data.authorization_url,
      reference,
    });
  })
);

/**
 * GET /credits/pack/verify?reference= — verify a one-off charge and grant.
 * Returns { success, paid, balance, credits, amountNaira } or 402 { paid: false }.
 */
router.get(
  '/pack/verify',
  asyncWrapper(async (req: Request, res: Response) => {
    const userId = (req.user as { id: string }).id;

    const reference = new URL(req.url, 'http://x').searchParams.get('reference')?.trim() ?? '';
    if (!reference) {
      res.status(400).json({ success: false, error: 'reference is required' });
      return;
    }

    let outcome: VerifyOutcome;
    try {
      outcome = await verifyAndGrant(reference, userId);
    } finally {
      await reconcilePendingPurchases(userId);
    }

    if (outcome.kind === 'not_paid') {
      res.status(402).json({ success: false, paid: false, message: outcome.message });
      return;
    }

    res.status(200).json({
      success: true,
      paid: true,
      balance: outcome.balance,
      credits: outcome.credits,
      amountNaira: outcome.amountNaira,
    });
  })
);

export default router;
