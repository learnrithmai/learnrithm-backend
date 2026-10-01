/**
 * Avatar tutor — LEDGER acceptance suite (Plan Task 7b, first half):
 * the mixed-journey invariants of the credit meter (mint → time passes →
 * settle) proved against the REAL routes + REAL Prisma + REAL MongoDB.
 *
 * Surface under test:
 *   POST /api/v2/avatar/session-token   — reservation (CONSUME row)
 *   POST /api/v2/avatar/session/settle  — server-authoritative refund
 *   GET  /api/v2/avatar/credits         — the cached balance the user sees
 *
 * Boot strategy (copied from examBank.e2e.test.ts — see that file for the
 * rationale): a REAL in-process MongoDB (pinned 5.0.28 binary, wiredTiger
 * replica set) with DATABASE_URL rewritten BEFORE any Prisma import (all
 * imports dynamic + type-only annotations), and the REAL v2 router mounted
 * on a fresh Express app with express.json. REAL frontendSessionAuth via a
 * seeded User + a JWT in the {user:{id,email,name}} payload shape.
 *
 * Anam stub (the ONLY fake): in-process http.Server on an ephemeral port,
 * always answering POST /v1/auth/session-token with {sessionToken:"jwt-stub"}
 * (this suite never exercises upstream failure — that's the mint suite).
 * ANAM_API_BASE is bound at anamService module load, so the stub URL is
 * written to process.env BEFORE the router import: no test can reach real
 * Anam. A capture array records bodies (used to assert the reserved-minutes
 * cap travels upstream as maxSessionLengthSeconds).
 *
 * Seeding writes credit rows DIRECTLY via Prisma (mirroring grantCredits
 * semantics) so the routes under test are never fed by their own helpers.
 * Backdating is done with a direct prisma update on the reservation row's
 * createdAt — that is the honest equivalent of "time passes", and is exactly
 * what settle reads.
 *
 * Data hygiene: every email/reason carries the 'e2etest-avatar-' prefix and
 * is purged + verified-empty in afterAll.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import express from 'express';
import type { Express } from 'express';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

// ── Infra boot (must precede ANY module that transitively loads Prisma or
//    anamService) ─────────────────────────────────────────────────────────────
let prisma: typeof import('@/config/db/prisma').default;
let v2Router: typeof import('@/routes/api/v2').default;
let ENV: typeof import('@/validations/envSchema').ENV;
let mongod: MongoMemoryReplSet;
let app: Express;

// ── Anam stub (the only fake) ────────────────────────────────────────────────
const stubCapture: { url: string; auth: string | undefined; body: unknown }[] = [];
let anamStub: http.Server;

beforeAll(async () => {
  mongod = await MongoMemoryReplSet.create({
    binary: { version: '5.0.28' }, // pinned to the binary cached in ~/.cache
    // Prisma's deleteMany/createMany wrap transactions → Mongo must be a
    // replica set; wiredTiger is required for the majority read concern.
    replSet: { count: 1, storageEngine: 'wiredTiger' },
    instanceOpts: [{ launchTimeout: 60000 }],
  });
  process.env.DATABASE_URL = mongod.getUri('learnrithm-avatar-ledger-e2e');

  // Stub FIRST — anamService binds ANAM_API_BASE at module load.
  anamStub = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: unknown = raw;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        /* keep raw string */
      }
      stubCapture.push({ url: req.url ?? '', auth: req.headers.authorization, body });
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Connection', 'close'); // no keep-alive sockets blocking afterAll
      if (req.url !== '/v1/auth/session-token') {
        res.statusCode = 404;
        res.end(JSON.stringify({ message: 'not found' }));
        return;
      }
      res.statusCode = 200;
      res.end(JSON.stringify({ sessionToken: 'jwt-stub' }));
    });
  });
  await new Promise<void>((resolve) =>
    anamStub.listen(0, '127.0.0.1', () => resolve()),
  );
  const port = (anamStub.address() as AddressInfo).port;
  process.env.ANAM_API_BASE = `http://127.0.0.1:${port}/v1`;
  process.env.ANAM_API_KEY = 'e2e-key';

  // Same runtime-specifier trick as examBank (tsc/CommonJS-friendly).
  const [prismaMod, routerMod, envMod] = await Promise.all(
    (
      [
        '../../config/db/prisma',
        '../../routes/api/v2',
        '../../validations/envSchema',
      ] as const
    ).map((s) => import(/* @vite-ignore */ s)),
  );
  prisma = prismaMod.default;
  v2Router = routerMod.default;
  ENV = envMod.ENV;

  app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use('/api/v2', v2Router);
}, 240_000);

// ─── Fixtures & helpers ──────────────────────────────────────────────────────

const unique = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const EMAIL_PREFIX = 'e2etest-avatar-ledger-';

const COURSE_CONTENT = {
  sections: [
    {
      title: 'Module 1',
      subtopics: [
        { title: 'Vectors intro', theory: 'A vector has magnitude and direction.', done: false },
        { title: 'Scalars', theory: 'Theory B', done: false },
      ],
    },
  ],
};

interface TestUser {
  id: string;
  email: string;
  token: string;
  courseId: string;
}

const seededUserIds: string[] = [];
/** Balance checkpoints recorded during the journeys (floors-at-zero row). */
const balanceCheckpoints: { step: string; balance: number }[] = [];

async function seedAvatarUser(role: string): Promise<TestUser> {
  const email = `${EMAIL_PREFIX}${role}-${unique()}@test.com`;
  const now = new Date();
  const user = await prisma.user.create({
    data: {
      email,
      name: `Avatar Ledger E2E ${role}`,
      method: 'email',
      plan: 'free',
      isVerified: true,
      archived: false,
      createdAt: now,
      lastLogin: now,
      revenuecatEntitlements: [],
    },
  });
  seededUserIds.push(user.id);
  const course = await prisma.course.create({
    data: {
      title: `E2E Avatar Ledger Course ${role}`,
      mainTopic: 'Physics',
      subtopic: 'Mathematics',
      content: JSON.stringify(COURSE_CONTENT),
      contentType: 'json',
      difficulty: 'medium',
      completed: false,
      progress: BigInt(0),
      createdAt: now,
      updatedAt: now,
      userEmail: email,
      userId: user.id,
    },
  });
  const token = jwt.sign(
    { user: { id: user.id, email, name: user.name } },
    ENV.JWT_SECRET,
    { expiresIn: '1h' },
  );
  return { id: user.id, email, token, courseId: course.id };
}

/**
 * Direct-row grant mirroring grantCredits semantics WITHOUT importing the
 * service — the suite must exercise the ROUTES, not the helpers it seeds
 * with. Every seeded grant is one GRANT ledger row + one balance increment.
 */
async function seedGrant(userId: string, amount: number): Promise<void> {
  const row = await prisma.userCreditBalance.upsert({
    where: { userId },
    create: { userId, balance: amount, lastGrantedAt: new Date() },
    update: { balance: { increment: amount } },
  });
  await prisma.creditLedger.create({
    data: { userId, type: 'GRANT', amount, balanceAfter: row.balance, reason: 'e2etest-grant' },
  });
}

async function balanceOf(userId: string): Promise<number> {
  const row = await prisma.userCreditBalance.findUnique({ where: { userId } });
  return row?.balance ?? 0;
}

async function checkpoint(step: string, userId: string): Promise<number> {
  const balance = await balanceOf(userId);
  balanceCheckpoints.push({ step, balance });
  return balance;
}

function mint(u: TestUser) {
  return request(app)
    .post('/api/v2/avatar/session-token')
    .set('Authorization', `Bearer ${u.token}`)
    .send({ courseId: u.courseId, lessonId: 'lesson-0-0' });
}

function settle(u: TestUser, sessionId: string) {
  return request(app)
    .post('/api/v2/avatar/session/settle')
    .set('Authorization', `Bearer ${u.token}`)
    .send({ sessionId });
}

function getCredits(u: TestUser) {
  return request(app).get('/api/v2/avatar/credits').set('Authorization', `Bearer ${u.token}`);
}

async function purgeE2EAvatarRows(): Promise<void> {
  const users = await prisma.user.findMany({
    where: { email: { startsWith: EMAIL_PREFIX } },
    select: { id: true },
  });
  const ids = users.map((u) => u.id);
  if (ids.length) {
    await prisma.creditLedger.deleteMany({ where: { userId: { in: ids } } });
    await prisma.userCreditBalance.deleteMany({ where: { userId: { in: ids } } });
  }
  await prisma.course.deleteMany({ where: { userEmail: { startsWith: EMAIL_PREFIX } } });
  await prisma.user.deleteMany({ where: { email: { startsWith: EMAIL_PREFIX } } });
}

// ─── The mixed-journey invariants ────────────────────────────────────────────

describe('Avatar tutor LEDGER — mixed-journey invariants (real routes · stubbed Anam)', () => {
  beforeAll(async () => {
    await purgeE2EAvatarRows(); // idempotent re-runs
  }, 60_000);

  let A!: TestUser; // journey 21: partial use → refund
  let B!: TestUser; // journey 22: over-use → no refund
  let sessionIdA = '';
  let sessionIdB = '';

  it('21 · full journey: grant 30 → mint reserves 10 → balance 20 → 3.5min pass → settle refunds 6 → balance 26', async () => {
    A = await seedAvatarUser('journey-a');

    // Grant 30 via direct rows (ledger-consistent, service not used).
    await seedGrant(A.id, 30);
    await checkpoint('21 after grant', A.id);

    // Mint — success path against the stub.
    const mintRes = await mint(A);
    expect(mintRes.status).toBe(200);
    expect(mintRes.body.success).toBe(true);
    expect(mintRes.body.sessionToken).toBe('jwt-stub');
    expect(mintRes.body.reservedCredits).toBe(10); // min(30, MAX_RESERVE=10)
    sessionIdA = mintRes.body.sessionId;
    // The reservation travels upstream as a hard cap.
    const cap = stubCapture[stubCapture.length - 1];
    expect((cap.body as { sessionOptions: { maxSessionLengthSeconds: number } })
      .sessionOptions.maxSessionLengthSeconds).toBe(600);

    // Reservation consumed: route view AND ledger row.
    expect((await getCredits(A)).body).toEqual({ success: true, balance: 20 });
    await checkpoint('21 after mint', A.id);
    const reservation = await prisma.creditLedger.findFirst({
      where: { userId: A.id, type: 'CONSUME', reason: `session:${sessionIdA}` },
    });
    expect(reservation).not.toBeNull();
    expect(reservation!.amount).toBe(-10);
    expect(reservation!.balanceAfter).toBe(20);

    // 3.5 minutes "pass": backdate the reservation's createdAt (settle reads
    // this row's timestamp — the client sends nothing but the sessionId).
    await prisma.creditLedger.update({
      where: { id: reservation!.id },
      data: { createdAt: new Date(Date.now() - 210_000) },
    });

    // Settle: ceil(3.5min) = 4 minutes used → 10−4 = 6 refunded.
    const settleRes = await settle(A, sessionIdA);
    expect(settleRes.status).toBe(200);
    expect(settleRes.body).toEqual({ success: true, minutesUsed: 4, refunded: 6 });

    expect((await getCredits(A)).body).toEqual({ success: true, balance: 26 });
    await checkpoint('21 after settle', A.id);

    // The refund is its own ledger row: ADJUST refund:<sessionId>.
    const refundRow = await prisma.creditLedger.findFirst({
      where: { userId: A.id, type: 'ADJUST', reason: `refund:${sessionIdA}` },
    });
    expect(refundRow).not.toBeNull();
    expect(refundRow!.amount).toBe(6);
    expect(refundRow!.balanceAfter).toBe(26);
  });

  it('22 · over-use: grant 3 → mint reserves 3 → 30min pass → settle refunds 0, minutesUsed 3, balance 0', async () => {
    B = await seedAvatarUser('journey-b');

    await seedGrant(B.id, 3);
    await checkpoint('22 after grant', B.id);

    const mintRes = await mint(B);
    expect(mintRes.status).toBe(200);
    expect(mintRes.body.reservedCredits).toBe(3); // whole balance, below the cap
    sessionIdB = mintRes.body.sessionId;

    expect((await getCredits(B)).body).toEqual({ success: true, balance: 0 });
    await checkpoint('22 after mint', B.id);
    const reservation = await prisma.creditLedger.findFirst({
      where: { userId: B.id, type: 'CONSUME', reason: `session:${sessionIdB}` },
    });
    expect(reservation).not.toBeNull();
    expect(reservation!.amount).toBe(-3);

    // 30 minutes pass — well past the whole reservation.
    await prisma.creditLedger.update({
      where: { id: reservation!.id },
      data: { createdAt: new Date(Date.now() - 30 * 60_000) },
    });

    const settleRes = await settle(B, sessionIdB);
    expect(settleRes.status).toBe(200);
    expect(settleRes.body).toEqual({ success: true, minutesUsed: 3, refunded: 0 });

    // Zero refund ⇒ NO refund ADJUST row was written at all.
    expect((await getCredits(B)).body).toEqual({ success: true, balance: 0 });
    await checkpoint('22 after settle', B.id);
    const refundCount = await prisma.creditLedger.count({
      where: { userId: B.id, type: 'ADJUST', reason: `refund:${sessionIdB}` },
    });
    expect(refundCount).toBe(0);
  });

  it('23 · ledger invariant: sum(creditLedger.amounts) === balance for both journeys', async () => {
    // A: +30 (grant) −10 (consume) +6 (refund) = 26
    // B: +3 (grant) −3 (consume) +0 (no refund row) = 0
    // Zero-amount rows (shortfalls) would contribute 0 — included by design.
    for (const [u, expected] of [
      [A, 26],
      [B, 0],
    ] as const) {
      const rows = await prisma.creditLedger.findMany({
        where: { userId: u.id },
        select: { amount: true },
      });
      const sum = rows.reduce((s, r) => s + r.amount, 0);
      expect(sum).toBe(expected);
      expect(await balanceOf(u.id)).toBe(expected); // balance == ledger truth
      expect((await getCredits(u)).body.balance).toBe(expected); // route agrees
    }
  });

  it('24 · every mutation has a ledger row: exact type counts + reasons for both journeys', async () => {
    const rowsA = await prisma.creditLedger.findMany({ where: { userId: A.id } });
    const rowsB = await prisma.creditLedger.findMany({ where: { userId: B.id } });

    // A: 1 grant + 1 consume + 1 refund.
    expect(rowsA).toHaveLength(3);
    expect(rowsA.filter((r) => r.type === 'GRANT')).toHaveLength(1);
    expect(rowsA.filter((r) => r.type === 'CONSUME')).toHaveLength(1);
    expect(rowsA.filter((r) => r.type === 'ADJUST')).toHaveLength(1);
    expect(rowsA.find((r) => r.type === 'CONSUME')!.reason).toBe(`session:${sessionIdA}`);
    expect(rowsA.find((r) => r.type === 'ADJUST')!.reason).toBe(`refund:${sessionIdA}`);
    // balanceAfter chain across the known rows: 30 → 20 → 26.
    expect(rowsA.find((r) => r.type === 'GRANT')!.balanceAfter).toBe(30);
    expect(rowsA.find((r) => r.type === 'CONSUME')!.balanceAfter).toBe(20);
    expect(rowsA.find((r) => r.type === 'ADJUST')!.balanceAfter).toBe(26);

    // B: 1 grant + 1 consume + ZERO refund rows (refunded 0 writes nothing).
    expect(rowsB).toHaveLength(2);
    expect(rowsB.filter((r) => r.type === 'GRANT')).toHaveLength(1);
    expect(rowsB.filter((r) => r.type === 'CONSUME')).toHaveLength(1);
    expect(rowsB.filter((r) => r.type === 'ADJUST')).toHaveLength(0);
    expect(rowsB.find((r) => r.type === 'CONSUME')!.reason).toBe(`session:${sessionIdB}`);
    expect(rowsB.map((r) => r.balanceAfter)).toEqual([3, 0]);
  });

  it('25 · balance floors at zero: never < 0 at any step of the journeys (or in the ledger)', async () => {
    // A direct clawback-style ADJUST is NOT reachable through these routes
    // (clawbackCredits only fires from the RevenueCat webhook — that route
    // with forged signatures belongs to the webhook suite), so this asserts
    // the fallback invariant: no step of journeys 21/22 ever went negative.
    expect(balanceCheckpoints.length).toBeGreaterThanOrEqual(6); // both journeys recorded
    for (const cp of balanceCheckpoints) {
      expect(cp.balance, `${cp.step}: balance ${cp.balance} < 0`).toBeGreaterThanOrEqual(0);
    }

    // Ledger-side floor: no row for either journey ever recorded a negative
    // running balance.
    const rows = await prisma.creditLedger.findMany({
      where: { userId: { in: [A.id, B.id] } },
    });
    for (const r of rows) expect(r.balanceAfter).toBeGreaterThanOrEqual(0);

    // And the final states are exactly the non-negative expected values.
    expect(await balanceOf(A.id)).toBe(26);
    expect(await balanceOf(B.id)).toBe(0);
  });
});

// ─── Teardown + hygiene verification ─────────────────────────────────────────

afterAll(async () => {
  if (prisma) {
    await purgeE2EAvatarRows();

    // Cleanup verification: zero prefixed rows survive.
    const [users, courses, ledger, balances] = await Promise.all([
      prisma.user.count({ where: { email: { startsWith: EMAIL_PREFIX } } }),
      prisma.course.count({ where: { userEmail: { startsWith: EMAIL_PREFIX } } }),
      prisma.creditLedger.count({
        where: { userId: { in: seededUserIds.length ? seededUserIds : ['none'] } },
      }),
      prisma.userCreditBalance.count({
        where: { userId: { in: seededUserIds.length ? seededUserIds : ['none'] } },
      }),
    ]);
    expect(users).toBe(0);
    expect(courses).toBe(0);
    expect(ledger).toBe(0);
    expect(balances).toBe(0);
  }

  // Close the Anam stub (force-kill pooled sockets) and the in-process mongod.
  if (anamStub) {
    (anamStub as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
    await new Promise<void>((resolve) => anamStub.close(() => resolve()));
  }
  if (mongod) await mongod.stop();
});
