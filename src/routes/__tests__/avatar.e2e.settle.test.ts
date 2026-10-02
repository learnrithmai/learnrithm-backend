/**
 * END-TO-END HTTP acceptance suite (Plan Task 7b, half 1) — avatar tutor
 * SETTLE endpoint. Real route chain, real middleware, real MongoDB, real
 * credit ledger; the ONLY fake is Anam, stubbed at the HTTP boundary so
 * minting inside these tests exercises the real reservation path.
 *
 * Surface under test (all behind the REAL frontendSessionAuth mount):
 *   POST /api/v2/avatar/session/settle   — server-authoritative settlement
 *   POST /api/v2/avatar/session-token    — mint (used only to create real
 *                                           reservations for settle rows)
 *   GET  /api/v2/avatar/credits          — balance read-back
 *
 * Boot strategy (copied from examBank.e2e.test.ts):
 *   - MongoMemoryReplSet (wiredTiger, binary pinned 5.0.28, launchTimeout
 *     60000) with DATABASE_URL rewritten BEFORE any Prisma import — every
 *     module import is dynamic, type-only `typeof import(...)` annotations.
 *   - Anam stub: in-process http.Server answering POST /v1/auth/session-token.
 *     ANAM_API_BASE is snapshot at anamService module load, so it must be set
 *     BEFORE the router import.
 *   - The real v2 router is mounted on a fresh Express app with the same JSON
 *     parser config as src/server.ts.
 *
 * Matrix rows under test (1-7):
 *   1. settle without minting (faucet attack)       → 404, nothing refunded
 *   2. user B settling user A's session             → 404 (reservation scoped
 *                                                      to userId)
 *   3. malformed sessionId (`'; DROP TABLE`)        → 400
 *   4. partial use: 3.5 min of a 10-min reservation → refund 6
 *   5. full use: 30 min of a 3-min reservation      → refund 0, no refund row
 *   6. replay of a settled session                  → alreadySettled, no
 *                                                      double refund
 *   7. settle is NOT rate limited (15 in a row)     → no 429
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import express from 'express';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Express } from 'express';

// ── Infra handles (all Prisma-touching imports are dynamic, after env boot) ──
let prisma: typeof import('@/config/db/prisma').default;
let v2Router: typeof import('@/routes/api/v2').default;
let ENV: typeof import('@/validations/envSchema').ENV;
let mongod: MongoMemoryReplSet;
let app: Express;

// ── Anam HTTP stub (the only fake in this suite) ────────────────────────────
let anamStub: http.Server;
let anamCalls = 0;
let lastAnamAuth: string | undefined;
let lastAnamBody: {
  clientLabel?: string;
  personaConfig?: { systemPrompt?: string; initialMessage?: string };
  sessionOptions?: { maxSessionLengthSeconds?: number };
} | undefined;

// ── Fixtures ─────────────────────────────────────────────────────────────────
const EMAIL_PREFIX = 'e2etest-avatar-settle-';
const COURSE_CONTENT = JSON.stringify({
  sections: [{ title: 'M1', subtopics: [{ title: 'L1', theory: 'T1', done: false }] }],
});
const LESSON_ID = 'lesson-0-0'; // the virtual id shape lessonResolver accepts

const unique = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const seededUserIds = new Set<string>();
const seededEmails = new Set<string>();

/** Seed a user + a course with one resolvable lesson, and mint a session JWT
 *  in the exact payload shape frontendSessionAuth verifies. */
async function seedUserWithCourse(label: string) {
  const email = `${EMAIL_PREFIX}${label}-${unique()}@test.com`;
  const now = new Date();
  const user = await prisma.user.create({
    data: {
      email,
      name: `Avatar Settle E2E ${label}`,
      method: 'email',
      plan: 'free',
      isVerified: true,
      archived: false,
      createdAt: now,
      lastLogin: now,
      revenuecatEntitlements: [],
    },
  });
  const course = await prisma.course.create({
    data: {
      title: `E2E Course ${label}`,
      mainTopic: 'e2etest-math',
      subtopic: 'e2etest-algebra',
      content: COURSE_CONTENT,
      contentType: 'text',
      difficulty: 'intermediate',
      completed: false,
      progress: BigInt(0),
      createdAt: now,
      updatedAt: now,
      userEmail: email,
      publicId: `e2etest-pub-${unique()}`,
    },
  });
  seededUserIds.add(user.id);
  seededEmails.add(email);
  const bearer = jwt.sign(
    { user: { id: user.id, email, name: `Avatar Settle E2E ${label}` } },
    ENV.JWT_SECRET,
    { expiresIn: '1h' },
  );
  return { user, course, bearer, email };
}

/** Seed credits as direct rows mirroring grantCredits semantics
 *  (balance-cache upsert + append-only ledger row). */
async function seedCredits(userId: string, amount: number, reason = 'seed') {
  const row = await prisma.userCreditBalance.upsert({
    where: { userId },
    create: { userId, balance: amount, lastGrantedAt: new Date() },
    update: { balance: { increment: amount } },
  });
  await prisma.creditLedger.create({
    data: { userId, type: 'GRANT', amount, balanceAfter: row.balance, reason },
  });
  return row.balance;
}

/** POST the mint route (real reservation + real Anam stub round-trip). */
function mint(bearer: string, courseId: string) {
  return request(app)
    .post('/api/v2/avatar/session-token')
    .set('Authorization', `Bearer ${bearer}`)
    .send({ courseId, lessonId: LESSON_ID });
}

/** POST the settle route. */
function settle(bearer: string, sessionId: unknown) {
  return request(app)
    .post('/api/v2/avatar/session/settle')
    .set('Authorization', `Bearer ${bearer}`)
    .send({ sessionId } as object);
}

const balanceOf = (userId: string) =>
  prisma.userCreditBalance
    .findUnique({ where: { userId } })
    .then((r) => r?.balance ?? 0);

const refundRow = (userId: string, sessionId: string) =>
  prisma.creditLedger.findFirst({
    where: { userId, type: 'ADJUST', reason: `refund:${sessionId}` },
  });

/** Backdate a reservation's CONSUME row to simulate elapsed session time —
 *  settle reads the AUTHORITATIVE createdAt from this row, never the client. */
async function backdateReservation(userId: string, sessionId: string, ms: number) {
  const row = await prisma.creditLedger.findFirst({
    where: { userId, type: 'CONSUME', reason: `session:${sessionId}` },
  });
  if (!row) throw new Error(`no reservation row found for session ${sessionId}`);
  await prisma.creditLedger.update({
    where: { id: row.id },
    data: { createdAt: new Date(Date.now() - ms) },
  });
  return row;
}

/** Mint + backdate helper shared by rows 4/5/6: returns the sessionId. */
async function mintAndBackdate(
  ctx: { user: { id: string }; course: { id: string }; bearer: string },
  backdateMs: number,
) {
  const minted = await mint(ctx.bearer, ctx.course.id);
  expect(minted.status).toBe(200);
  expect(minted.body.success).toBe(true);
  expect(minted.body.sessionToken).toBe('jwt-stub'); // proof the stub is on the path
  const sessionId = minted.body.sessionId as string;
  await backdateReservation(ctx.user.id, sessionId, backdateMs);
  return { sessionId, reservedCredits: minted.body.reservedCredits as number };
}

// ── Infra boot ───────────────────────────────────────────────────────────────
beforeAll(async () => {
  // 1. Real MongoDB replica set (examBank recipe verbatim).
  mongod = await MongoMemoryReplSet.create({
    binary: { version: '5.0.28' }, // pinned to the binary cached in ~/.cache
    // Prisma's deleteMany/createMany wrap transactions → Mongo must be a
    // replica set, exactly like the production deployment. wiredTiger is
    // required: ephemeralForTest rejects the majority read concern Prisma's
    // transactions use (error 148).
    replSet: { count: 1, storageEngine: 'wiredTiger' },
    instanceOpts: [{ launchTimeout: 60000 }],
  });
  process.env.DATABASE_URL = mongod.getUri('learnrithm-avatar-settle-e2e');

  // 2. Anam stub. ANAM_API_BASE binds at anamService module load, so this env
  //    override MUST precede the router import below.
  anamStub = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      anamCalls += 1;
      lastAnamAuth = req.headers.authorization;
      try {
        lastAnamBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        lastAnamBody = undefined;
      }
      if (req.method === 'POST' && req.url?.startsWith('/v1/auth/session-token')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ sessionToken: 'jwt-stub' }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found (stub)' }));
    });
  });
  await new Promise<void>((resolve) => anamStub.listen(0, '127.0.0.1', resolve));
  const anamPort = (anamStub.address() as AddressInfo).port;
  process.env.ANAM_API_BASE = `http://127.0.0.1:${anamPort}/v1`;
  process.env.ANAM_API_KEY = 'e2e-key';

  // 3. Dynamic imports AFTER the env rewrite (see examBank.e2e.test.ts for the
  //    tsc/module rationale behind runtime-built relative specifiers).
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

  // 4. Fresh app: the REAL v2 router chain (frontendSessionAuth at the
  //    /avatar mount, avatarRateLimiter on mint only) + server.ts parser config.
  app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use('/api/v2', v2Router);
}, 240_000);

// ─── Matrix rows ─────────────────────────────────────────────────────────────
describe('Avatar tutor settle — E2E (real routes · real middleware · real Mongo · stubbed Anam)', () => {
  afterAll(async () => {
    // Purge every prefixed row this suite owns, then VERIFY zero leftovers.
    await prisma.creditLedger.deleteMany({ where: { userId: { in: [...seededUserIds] } } });
    await prisma.userCreditBalance.deleteMany({
      where: { userId: { in: [...seededUserIds] } },
    });
    await prisma.course.deleteMany({
      where: { userEmail: { startsWith: EMAIL_PREFIX } },
    });
    await prisma.user.deleteMany({
      where: { email: { in: [...seededEmails] } },
    });

    const [users, courses, ledger, balances] = await Promise.all([
      prisma.user.count({ where: { email: { startsWith: EMAIL_PREFIX } } }),
      prisma.course.count({ where: { userEmail: { startsWith: EMAIL_PREFIX } } }),
      prisma.creditLedger.count({ where: { userId: { in: [...seededUserIds] } } }),
      prisma.userCreditBalance.count({ where: { userId: { in: [...seededUserIds] } } }),
    ]);
    expect(users).toBe(0);
    expect(courses).toBe(0);
    expect(ledger).toBe(0);
    expect(balances).toBe(0);
  }, 60_000);

  it('1. settle without minting (faucet attack): unknown session → 404, balance unchanged, no refund row', async () => {
    const { user, bearer } = await seedUserWithCourse('faucet');
    await seedCredits(user.id, 5);
    expect(await balanceOf(user.id)).toBe(5);

    const res = await settle(bearer, randomUUID());

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Unknown session' });
    // Balance unchanged via the ledger cache AND via the real GET route.
    expect(await balanceOf(user.id)).toBe(5);
    const credits = await request(app)
      .get('/api/v2/avatar/credits')
      .set('Authorization', `Bearer ${bearer}`);
    expect(credits.status).toBe(200);
    expect(credits.body).toEqual({ success: true, balance: 5 });
    // And no refund row appeared for any session.
    const refunds = await prisma.creditLedger.findMany({
      where: { userId: user.id, type: 'ADJUST', reason: { startsWith: 'refund:' } },
    });
    expect(refunds).toHaveLength(0);
  }, 30_000);

  it('2. unknown-user attack: user B settling user A’s sessionId → 404, A’s reservation untouched', async () => {
    const a = await seedUserWithCourse('owner-a');
    const b = await seedUserWithCourse('attacker-b');
    await seedCredits(a.user.id, 10);

    // A mints (real reservation row scoped to A).
    const minted = await mint(a.bearer, a.course.id);
    expect(minted.status).toBe(200);
    const sessionId = minted.body.sessionId as string;

    // B tries to settle A's session.
    const res = await settle(b.bearer, sessionId);

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Unknown session' });
    // The reservation still belongs to A and was NOT settled/refunded.
    const aReservation = await prisma.creditLedger.findFirst({
      where: { userId: a.user.id, type: 'CONSUME', reason: `session:${sessionId}` },
    });
    expect(aReservation).not.toBeNull();
    expect(await balanceOf(a.user.id)).toBe(0);
    await expect(refundRow(a.user.id, sessionId)).resolves.toBeNull();
    await expect(refundRow(b.user.id, sessionId)).resolves.toBeNull();
    // B never gets a ledger row out of A's session id.
    const bRows = await prisma.creditLedger.findMany({ where: { userId: b.user.id } });
    expect(bRows).toHaveLength(0);
  }, 30_000);

  it('3. malformed sessionId `; DROP TABLE` → 400 (regex gate; queries are parameterized anyway)', async () => {
    const { bearer } = await seedUserWithCourse('sqli');
    const res = await settle(bearer, "'; DROP TABLE credit_ledgers; --");
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'sessionId is required' });
  }, 30_000);

  it('4. partial use: 10 reserved, 3.5 min elapsed → refunded 6, minutesUsed 4, single ADJUST refund row of 6', async () => {
    const { user, course, bearer } = await seedUserWithCourse('partial');
    await seedCredits(user.id, 10);

    const { sessionId, reservedCredits } = await mintAndBackdate(
      { user, course, bearer },
      3.6 * 60_000, // NOT 3.5 — that lands exactly on the 30s-grace ceil boundary and flakes
    );
    expect(reservedCredits).toBe(10);
    // Mint dropped the balance to 0.
    expect(await balanceOf(user.id)).toBe(0);
    // The stub really served the mint, keyed with our API key and session label.
    expect(anamCalls).toBeGreaterThan(0);
    expect(lastAnamAuth).toBe('Bearer e2e-key');
    expect(lastAnamBody?.clientLabel).toBe(sessionId);
    expect(lastAnamBody?.sessionOptions?.maxSessionLengthSeconds).toBe(600);

    const res = await settle(bearer, sessionId);

    // 3.6 min elapsed − 30s connection grace ≈ 3.1 billable → ceil 4 → 10 − 4 = 6 refunded.
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, minutesUsed: 4, refunded: 6 });
    expect(await balanceOf(user.id)).toBe(6);

    const row = await refundRow(user.id, sessionId);
    expect(row).toMatchObject({
      type: 'ADJUST',
      amount: 6,
      balanceAfter: 6,
      reason: `refund:${sessionId}`,
    });
    // Exactly one refund row for this session.
    const refundRows = await prisma.creditLedger.findMany({
      where: { userId: user.id, reason: `refund:${sessionId}` },
    });
    expect(refundRows).toHaveLength(1);
  }, 30_000);

  it('5. full use: 3 reserved, 30 min elapsed → refunded 0, minutesUsed 3, NO refund row', async () => {
    const { user, course, bearer } = await seedUserWithCourse('full');
    await seedCredits(user.id, 3);

    const { sessionId, reservedCredits } = await mintAndBackdate(
      { user, course, bearer },
      30 * 60_000,
    );
    expect(reservedCredits).toBe(3); // min(balance, 10)
    expect(await balanceOf(user.id)).toBe(0);

    const res = await settle(bearer, sessionId);

    // min(3, ceil(30)) = 3 minutes used → nothing to refund.
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, minutesUsed: 3, refunded: 0 });
    expect(await balanceOf(user.id)).toBe(0);
    // A zero refund writes NO ledger row at all.
    await expect(refundRow(user.id, sessionId)).resolves.toBeNull();
    // Ledger for this user is exactly: seed GRANT + mint CONSUME (order-
    // insensitive: the backdated CONSUME row predates the seed GRANT).
    const rows = await prisma.creditLedger.findMany({ where: { userId: user.id } });
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => [r.type, r.amount, r.reason]).sort()).toEqual(
      [
        ['CONSUME', -3, `session:${sessionId}`],
        ['GRANT', 3, 'seed'],
      ].sort(),
    );
  }, 30_000);

  it('6. replay: settling an already-settled session → alreadySettled:true, refunded 0, no second refund row', async () => {
    const { user, course, bearer } = await seedUserWithCourse('replay');
    await seedCredits(user.id, 10);

    const { sessionId } = await mintAndBackdate({ user, course, bearer }, 3.5 * 60_000);

    // First settle: partial use → refund 6 (idempotency marker written).
    const first = await settle(bearer, sessionId);
    expect(first.status).toBe(200);
    expect(first.body.refunded).toBe(6);
    expect(await balanceOf(user.id)).toBe(6);

    // Replay the exact same settle.
    const replay = await settle(bearer, sessionId);

    expect(replay.status).toBe(200);
    expect(replay.body).toEqual({
      success: true,
      refunded: 0,
      minutesUsed: 10, // -reservation.amount, echoed for the client
      alreadySettled: true,
    });
    // Still exactly ONE refund row, balance unchanged by the replay.
    const refundRows = await prisma.creditLedger.findMany({
      where: { userId: user.id, reason: `refund:${sessionId}` },
    });
    expect(refundRows).toHaveLength(1);
    expect(await balanceOf(user.id)).toBe(6);
  }, 30_000);

  it('7. settle is NOT rate limited: 15 settles in a row (mix of 200 replays and 404s) — none 429', async () => {
    const { user, course, bearer } = await seedUserWithCourse('burst');
    await seedCredits(user.id, 10);

    // Mint + settle once so replays return 200 alongside the 404 flood.
    const { sessionId } = await mintAndBackdate({ user, course, bearer }, 60_000);
    const first = await settle(bearer, sessionId);
    expect(first.status).toBe(200);

    // 15 consecutive settles: 10 unknown session ids (404) + 5 replays (200).
    const statuses: number[] = [];
    for (let i = 0; i < 10; i++) {
      const res = await settle(bearer, randomUUID());
      statuses.push(res.status);
    }
    for (let i = 0; i < 5; i++) {
      const res = await settle(bearer, sessionId);
      statuses.push(res.status);
    }

    expect(statuses).toHaveLength(15);
    expect(statuses.filter((s) => s === 404)).toHaveLength(10);
    expect(statuses.filter((s) => s === 200)).toHaveLength(5);
    // THE assertion of this row: the settle route never throttles.
    expect(statuses).not.toContain(429);
  }, 60_000);
});

// Stop the in-process mongod + Anam stub after everything (incl. cleanup).
afterAll(async () => {
  if (anamStub) {
    await new Promise<void>((resolve) => anamStub.close(() => resolve()));
  }
  // guard: if infra boot failed, mongod was never assigned
  if (mongod) await mongod.stop();
});
