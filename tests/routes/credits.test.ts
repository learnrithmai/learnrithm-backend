// ─── Credit-pack purchase flow (/credits/pack/*) ─────────────────────────────
// Ported from web-app /api/credits/pack tests (2026-12-11) when the pack flow
// moved to the backend (web Prisma Accelerate retired). Covers checkout +
// verify guard order, idempotent granting, and stale-pending reconciliation.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import creditsRouter from '@/routes/api/v2/credits';

const PACKS = [
  { credits: 10, priceNaira: 1500, priceKobo: 150_000 },
  { credits: 30, priceNaira: 3500, priceKobo: 350_000 },
  { credits: 60, priceNaira: 6000, priceKobo: 600_000 },
];
const REF = 'crpack_234567_1730000000000';
const USER = { id: 'user123456', email: 't@example.com' };

const mocks = vi.hoisted(() => ({
  creditPackPurchase: {
    create: vi.fn(),
    findMany: vi.fn(),
    updateMany: vi.fn(),
  },
  creditLedger: {
    findFirst: vi.fn(),
    create: vi.fn(),
  },
  userCreditBalance: {
    upsert: vi.fn(),
    updateMany: vi.fn(),
    findUnique: vi.fn(),
  },
}));

vi.mock('@/config/db/prisma', () => ({ default: mocks }));

vi.mock('@/utils/paystackUtils', () => ({
  paystackService: {
    initializeTransaction: vi.fn(),
    verifyTransaction: vi.fn(),
  },
}));

import { paystackService } from '@/utils/paystackUtils';

function buildApp() {
  const app = express();
  app.use(express.json());
  // The real router is mounted behind frontendSessionAuth in index.ts; stand in
  // a session here so handlers see req.user.
  app.use('/credits', ((req: express.Request, _res: express.Response, next: express.NextFunction) => {
    (req as unknown as { user: unknown }).user = USER;
    next();
  }) as express.RequestHandler, creditsRouter);
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.NEXT_PUBLIC_CREDIT_PACKS = JSON.stringify(PACKS);
  mocks.creditLedger.findFirst.mockResolvedValue(null);
  mocks.creditLedger.create.mockResolvedValue({});
  mocks.userCreditBalance.upsert.mockImplementation(async ({ update }: { update: { balance: { increment: number } } }) => ({
    balance: update.balance.increment,
  }));
  mocks.userCreditBalance.findUnique.mockResolvedValue({ balance: 10 });
  mocks.userCreditBalance.updateMany.mockResolvedValue({});
  mocks.creditPackPurchase.create.mockResolvedValue({});
  mocks.creditPackPurchase.findMany.mockResolvedValue([]);
  mocks.creditPackPurchase.updateMany.mockResolvedValue({});
});

describe('POST /credits/pack/checkout', () => {
  it('initializes a one-off charge and persists a pending row', async () => {
    (paystackService.initializeTransaction as ReturnType<typeof vi.fn>).mockResolvedValue({
      status: true,
      data: { authorization_url: 'https://paystack.test/abc', reference: REF },
    });

    const res = await request(buildApp()).post('/credits/pack/checkout').send({ credits: 30 });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.authorization_url).toBe('https://paystack.test/abc');
    expect(res.body.reference).toMatch(/^crpack_123456_\d+$/);
    const initArg = (paystackService.initializeTransaction as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(initArg.amount).toBe(350_000); // priceKobo
    expect(initArg.metadata).toMatchObject({ userId: USER.id, credits: 30, purpose: 'credit_pack' });
    expect(mocks.creditPackPurchase.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ userId: USER.id, credits: 30, amountKobo: 350_000, status: 'pending' }),
    });
  });

  it('rejects non-numeric credits with 400', async () => {
    const res = await request(buildApp()).post('/credits/pack/checkout').send({});
    expect(res.status).toBe(400);
    expect(mocks.creditPackPurchase.create).not.toHaveBeenCalled();
  });

  it('rejects packs not in the catalog with 400', async () => {
    const res = await request(buildApp()).post('/credits/pack/checkout').send({ credits: 999 });
    expect(res.status).toBe(400);
  });

  it('returns 502 when Paystack init fails and creates no row', async () => {
    (paystackService.initializeTransaction as ReturnType<typeof vi.fn>).mockResolvedValue({
      status: false,
      message: 'Network error',
    });
    const res = await request(buildApp()).post('/credits/pack/checkout').send({ credits: 10 });
    expect(res.status).toBe(502);
    expect(mocks.creditPackPurchase.create).not.toHaveBeenCalled();
  });
});

describe('GET /credits/pack/verify', () => {
  function mockSuccess(metadata: Record<string, unknown>, amount = 350_000) {
    (paystackService.verifyTransaction as ReturnType<typeof vi.fn>).mockResolvedValue({
      status: true,
      data: { status: 'success', amount, metadata },
    });
  }

  it('grants credits on a verified pack and marks the row granted', async () => {
    mockSuccess({ userId: USER.id, credits: 30, purpose: 'credit_pack' });

    const res = await request(buildApp()).get('/credits/pack/verify?reference=x1');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, paid: true, credits: 30, amountNaira: 3500, balance: 10 });
    expect(mocks.creditLedger.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ userId: USER.id, type: 'PURCHASE', amount: 30, reason: 'paystack:x1' }),
    });
    expect(mocks.creditPackPurchase.updateMany).toHaveBeenCalledWith({
      where: { reference: 'x1' },
      data: expect.objectContaining({ status: 'granted' }),
    });
  });

  it('is idempotent — a repeat verify does not double-grant', async () => {
    mockSuccess({ userId: USER.id, credits: 30, purpose: 'credit_pack' });
    mocks.creditLedger.findFirst.mockResolvedValue({ id: 'ledger-1' }); // already granted

    const res = await request(buildApp()).get('/credits/pack/verify?reference=x1');

    expect(res.status).toBe(200);
    expect(mocks.userCreditBalance.upsert).not.toHaveBeenCalled();
    expect(mocks.creditLedger.create).not.toHaveBeenCalled();
  });

  it('returns 402 not_paid for a real transaction that did not go through', async () => {
    (paystackService.verifyTransaction as ReturnType<typeof vi.fn>).mockResolvedValue({
      status: true,
      data: { status: 'abandoned', amount: 150_000, metadata: {} },
    });

    const res = await request(buildApp()).get('/credits/pack/verify?reference=x2');

    expect(res.status).toBe(402);
    expect(res.body.paid).toBe(false);
    expect(mocks.creditPackPurchase.updateMany).toHaveBeenCalledWith({
      where: { reference: 'x2' },
      data: { status: 'failed' },
    });
  });

  it('rejects non-credit-pack payments with 403', async () => {
    mockSuccess({ userId: USER.id, credits: 30, purpose: 'something_else' });
    const res = await request(buildApp()).get('/credits/pack/verify?reference=x3');
    expect(res.status).toBe(403);
  });

  it('rejects payments belonging to another account with 403', async () => {
    mockSuccess({ userId: 'someone-else', credits: 30, purpose: 'credit_pack' });
    const res = await request(buildApp()).get('/credits/pack/verify?reference=x4');
    expect(res.status).toBe(403);
  });

  it('rejects amount mismatches against the catalog with 400', async () => {
    mockSuccess({ userId: USER.id, credits: 30, purpose: 'credit_pack' }, 100); // paid less
    const res = await request(buildApp()).get('/credits/pack/verify?reference=x5');
    expect(res.status).toBe(400);
  });

  it('requires a reference with 400', async () => {
    const res = await request(buildApp()).get('/credits/pack/verify');
    expect(res.status).toBe(400);
  });

  it('reconciles stale pending rows on the next verify (lost callback still lands)', async () => {
    // Primary verify: a fresh paid pack.
    mockSuccess({ userId: USER.id, credits: 30, purpose: 'credit_pack' });
    // One stale pending row from an abandoned checkout whose payment DID complete.
    mocks.creditPackPurchase.findMany.mockResolvedValue([
      { reference: 'stale-1', credits: 10, amountKobo: 150_000 },
    ]);
    const verifyMock = paystackService.verifyTransaction as ReturnType<typeof vi.fn>;
    verifyMock.mockImplementation(async (reference: string) =>
      reference === 'stale-1'
        ? { status: true, data: { status: 'success', amount: 150_000, metadata: { userId: USER.id, credits: 10, purpose: 'credit_pack' } } }
        : { status: true, data: { status: 'success', amount: 350_000, metadata: { userId: USER.id, credits: 30, purpose: 'credit_pack' } } }
    );

    const res = await request(buildApp()).get('/credits/pack/verify?reference=fresh');

    expect(res.status).toBe(200);
    // Stale row got verified and granted too (10 + 30 credits across grants).
    const reasons = mocks.creditLedger.create.mock.calls.map((c) => c[0].data.reason);
    expect(reasons).toContain('paystack:stale-1');
    expect(reasons).toContain('paystack:fresh');
  });
});
