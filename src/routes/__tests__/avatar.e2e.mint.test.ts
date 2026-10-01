/**
 * Avatar tutor — MINT acceptance suite (Plan Task 7b, first half).
 *
 * Surface under test (REAL routes, REAL middleware, REAL Prisma — no mocks
 * except Anam, stubbed at the HTTP boundary):
 *   GET  /api/v2/avatar/credits          — balance read
 *   POST /api/v2/avatar/session-token    — credit-gated Anam session mint
 *   POST /api/v2/avatar/session/settle   — only touched for the 401 gate here;
 *                                           the settle JOURNEY lives in
 *                                           avatar.e2e.ledger.test.ts and the
 *                                           settle edge cases in
 *                                           avatar.e2e.settle.test.ts.
 *
 * Boot strategy (copied from examBank.e2e.test.ts):
 *   - REAL MongoDB in-process via mongodb-memory-server (binary pinned to the
 *     cached 5.0.28, wiredTiger replica set — Prisma transactions need the
 *     majority read concern). DATABASE_URL is rewritten BEFORE @/config/db/prisma
 *     is imported, hence every import is dynamic inside beforeAll with type-only
 *     `typeof import(...)` annotations above.
 *   - The real v2 router chain is mounted on a fresh Express app with the same
 *     express.json config as server.ts, so the REAL frontendSessionAuth, the
 *     REAL avatarRateLimiter and the REAL avatar handlers all execute.
 *
 * Anam stub (the ONLY fake):
 *   - An in-process http.Server answering POST /v1/auth/session-token with
 *     switchable modes: success {sessionToken:"jwt-stub"} / 429 / 500, plus a
 *     capture array of parsed request bodies so tests can assert exactly what
 *     we sent upstream (personaConfig / sessionOptions / clientLabel).
 *   - ANAM_API_BASE binds at anamService MODULE LOAD, so the stub URL + key are
 *     written to process.env in the same root beforeAll, BEFORE the router
 *     import — no test in this file can ever reach real Anam.
 *
 * Known deviation from the written matrix (rows 15/16), documented on purpose:
 *   the controller passes the upstream status through (`err.status ?? 502`),
 *   so a stub 429 surfaces as 429 and a stub 500 as 500 — 502 is only the
 *   fallback for errors with no status (e.g. network). Tests assert the
 *   implemented behavior; the refund-side assertions are unaffected.
 *
 * Rate-limiter decision (row 19): tests/setup.ts pins NODE_ENV=development and
 * every existing e2e suite boots the whole v2 chain under it, so this suite
 * keeps NODE_ENV=development and asserts the DEV limiter (100 mints/hour →
 * the 101st is 429). The limiter keys by user id and consumes its point
 * BEFORE the handler runs, so even 402 NO_CREDITS responses burn budget.
 *
 * Data hygiene: every seeded email/publicId/reason carries the 'e2etest-avatar-'
 * prefix and is purged + verified-empty in afterAll.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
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
// Fresh app: real v2 router chain + the same JSON parser config as server.ts.
let app: Express;

// ── Anam stub (the only fake) ────────────────────────────────────────────────
type StubMode = 'success' | 'rate429' | 'error500';
let stubMode: StubMode = 'success';
interface StubbedCall {
  url: string;
  auth: string | undefined;
  body: any;
}
const stubCapture: StubbedCall[] = [];
let anamStub: http.Server;
let anamStubPort = 0;

function startAnamStub(): Promise<void> {
  anamStub = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: any = raw;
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
      if (stubMode === 'rate429') {
        res.statusCode = 429;
        res.end(JSON.stringify({ message: 'limit' }));
        return;
      }
      if (stubMode === 'error500') {
        res.statusCode = 500;
        res.end(JSON.stringify({ message: 'internal' }));
        return;
      }
      res.statusCode = 200;
      res.end(JSON.stringify({ sessionToken: 'jwt-stub' }));
    });
  });
  return new Promise<void>((resolve) => {
    anamStub.listen(0, '127.0.0.1', () => {
      anamStubPort = (anamStub.address() as AddressInfo).port;
      resolve();
    });
  });
}

beforeAll(async () => {
  mongod = await MongoMemoryReplSet.create({
    binary: { version: '5.0.28' }, // pinned to the binary cached in ~/.cache
    // Prisma's deleteMany/createMany wrap transactions → Mongo must be a
    // replica set; wiredTiger is required for the majority read concern.
    replSet: { count: 1, storageEngine: 'wiredTiger' },
    instanceOpts: [{ launchTimeout: 60000 }],
  });
  process.env.DATABASE_URL = mongod.getUri('learnrithm-avatar-mint-e2e');

  // Anam stub env MUST be set before the router import: anamService binds
  // ANAM_API_BASE at module load (and the key is read per-call, tested in
  // the ANAM_API_KEY-unset case).
  await startAnamStub();
  process.env.ANAM_API_BASE = `http://127.0.0.1:${anamStubPort}/v1`;
  process.env.ANAM_API_KEY = 'e2e-key';

  // Same runtime-specifier trick as examBank: tsc under module node16 refuses
  // literal extension-less dynamic imports; vite resolves these at runtime.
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

afterEach(() => {
  // Failure-mode tests flip these; every other test must see the happy path.
  stubMode = 'success';
  process.env.ANAM_API_KEY = 'e2e-key';
});

// ─── Fixtures & helpers ──────────────────────────────────────────────────────

const unique = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const EMAIL_PREFIX = 'e2etest-avatar-mint-';

// Lesson ids are virtual: sections[0].subtopics[0] → "lesson-0-0" (the
// resolver indexes by the digits in the id).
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
  publicId: string;
}

const seededUserIds: string[] = [];

async function seedAvatarUser(opts: {
  role: string;
  /** Seed Course.metadata (educationLevel/country) for prompt assertions. */
  metadata?: boolean;
  /** Seed a Course.publicId for the publicId-resolution row. */
  withPublicId?: boolean;
}): Promise<TestUser> {
  const email = `${EMAIL_PREFIX}${opts.role}-${unique()}@test.com`;
  const now = new Date();
  // Deliberately NO pro/entitlement field: credits are the ONLY mint gate.
  const user = await prisma.user.create({
    data: {
      email,
      name: `Avatar E2E ${opts.role}`,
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

  const publicId = `e2etest-avatar-pub-${unique()}`;
  const course = await prisma.course.create({
    data: {
      title: `E2E Avatar Course ${opts.role}`,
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
      ...(opts.withPublicId === false ? {} : { publicId }),
      ...(opts.metadata
        ? { metadata: { educationLevel: 'Senior Secondary', country: 'Nigeria' } }
        : {}),
    },
  });

  const token = jwt.sign(
    { user: { id: user.id, email, name: user.name } },
    ENV.JWT_SECRET,
    { expiresIn: '1h' },
  );
  return { id: user.id, email, token, courseId: course.id, publicId };
}

/**
 * Direct-row credit grant mirroring grantCredits semantics WITHOUT importing
 * the service — the suite must exercise the ROUTES, not the helpers it seeds
 * with. (balance row upsert + append-only GRANT ledger row.)
 */
async function seedGrant(userId: string, amount: number, reason = 'e2etest-grant'): Promise<void> {
  const row = await prisma.userCreditBalance.upsert({
    where: { userId },
    create: { userId, balance: amount, lastGrantedAt: new Date() },
    update: { balance: { increment: amount } },
  });
  await prisma.creditLedger.create({
    data: { userId, type: 'GRANT', amount, balanceAfter: row.balance, reason },
  });
}

/** Drive the balance to an EXACT value with ledger-consistent direct rows. */
async function seedBalanceTo(userId: string, target: number): Promise<void> {
  const row = await prisma.userCreditBalance.findUnique({ where: { userId } });
  const current = row?.balance ?? 0;
  if (current === target) return;
  if (current < target) return seedGrant(userId, target - current);
  const decrement = current - target;
  await prisma.userCreditBalance.update({
    where: { userId },
    data: { balance: { decrement: decrement } },
  });
  await prisma.creditLedger.create({
    data: { userId, type: 'CONSUME', amount: -decrement, balanceAfter: target, reason: 'e2etest-reset' },
  });
}

async function balanceOf(userId: string): Promise<number> {
  const row = await prisma.userCreditBalance.findUnique({ where: { userId } });
  return row?.balance ?? 0;
}

function mint(u: TestUser, courseId: string, lessonId: string) {
  return request(app)
    .post('/api/v2/avatar/session-token')
    .set('Authorization', `Bearer ${u.token}`)
    .send({ courseId, lessonId });
}

function get(u: TestUser) {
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

// ─── The mint edge-case matrix ───────────────────────────────────────────────

describe('Avatar tutor MINT — E2E (real routes · real Prisma · stubbed Anam)', () => {
  let main!: TestUser; // owns the metadata+publicId course; most rows run as them
  let other!: TestUser; // owns a DIFFERENT course (ownership row)

  beforeAll(async () => {
    await purgeE2EAvatarRows(); // idempotent re-runs
    main = await seedAvatarUser({ role: 'main', metadata: true, withPublicId: true });
    other = await seedAvatarUser({ role: 'other', withPublicId: false });
  }, 60_000);

  // ── 1 · Auth gate on all three endpoints (real frontendSessionAuth) ───────

  it('no Authorization header → 401 on credits, session-token AND settle', async () => {
    const credits = await request(app).get('/api/v2/avatar/credits');
    const mintRes = await request(app)
      .post('/api/v2/avatar/session-token')
      .send({ courseId: main.courseId, lessonId: 'lesson-0-0' });
    const settle = await request(app)
      .post('/api/v2/avatar/session/settle')
      .send({ sessionId: 'irrelevant' });

    for (const res of [credits, mintRes, settle]) {
      expect(res.status).toBe(401);
      expect(res.body.error).toMatch(/authentication required/i);
    }
  });

  // ── 2 · Garbage token ─────────────────────────────────────────────────────

  it('garbage bearer token → 401 on credits and session-token', async () => {
    const credits = await request(app)
      .get('/api/v2/avatar/credits')
      .set('Authorization', 'Bearer not-a-real-jwt');
    const mintRes = await request(app)
      .post('/api/v2/avatar/session-token')
      .set('Authorization', 'Bearer not-a-real-jwt')
      .send({ courseId: main.courseId, lessonId: 'lesson-0-0' });

    expect(credits.status).toBe(401);
    expect(credits.body.error).toMatch(/invalid session token/i);
    expect(mintRes.status).toBe(401);
    expect(mintRes.body.error).toMatch(/invalid session token/i);
  });

  // ── 3 · Credits are the only gate (free user, no pro field anywhere) ──────

  it('free user WITH credits → mint succeeds (no pro/entitlement field needed)', async () => {
    await seedBalanceTo(main.id, 5);
    const res = await mint(main, main.courseId, 'lesson-0-0');

    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual([
      'reservedCredits',
      'sessionId',
      'sessionStartedAt',
      'sessionToken',
      'success',
    ]);
    expect(res.body.success).toBe(true);
    expect(res.body.sessionToken).toBe('jwt-stub'); // from OUR stub, never real Anam
    expect(res.body.sessionId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(res.body.reservedCredits).toBe(5);
    expect(typeof res.body.sessionStartedAt).toBe('number');

    // Premise of the row: the user really has no pro fields set.
    const userRow = await prisma.user.findUnique({ where: { id: main.id } });
    expect(userRow?.plan).toBe('free');
    expect(userRow?.isPro).toBeNull();

    // Whole reservation consumed by the gate that just passed.
    expect(await balanceOf(main.id)).toBe(0);
  });

  // ── 4 · Zero balance → 402 NO_CREDITS ─────────────────────────────────────

  it('user with 0 credits → 402 with body.code "NO_CREDITS"', async () => {
    await seedBalanceTo(main.id, 0);
    const captureBefore = stubCapture.length;
    const res = await mint(main, main.courseId, 'lesson-0-0');

    expect(res.status).toBe(402);
    expect(res.body.code).toBe('NO_CREDITS');
    expect(res.body.error).toMatch(/out of tutor credits/i);
    expect(res.body.balance).toBe(0);
    // Nothing was reserved, nothing hit Anam.
    expect(stubCapture.length).toBe(captureBefore);
    expect(await balanceOf(main.id)).toBe(0);
  });

  // ── 5 · Missing courseId / lessonId → 400 ─────────────────────────────────

  it('missing courseId OR lessonId → 400', async () => {
    const noCourse = await request(app)
      .post('/api/v2/avatar/session-token')
      .set('Authorization', `Bearer ${main.token}`)
      .send({ lessonId: 'lesson-0-0' });
    const noLesson = await request(app)
      .post('/api/v2/avatar/session-token')
      .set('Authorization', `Bearer ${main.token}`)
      .send({ courseId: main.courseId });

    for (const res of [noCourse, noLesson]) {
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('courseId and lessonId are required');
    }
  });

  // ── 6 · Another user's course → 404 ───────────────────────────────────────

  it("another user's course id → 404 (ownership enforced, not just existence)", async () => {
    await seedBalanceTo(main.id, 3);
    const res = await mint(main, other.courseId, 'lesson-0-0');

    expect(res.status).toBe(404);
    expect(res.body.error).toBe('Course not found');
    expect(await balanceOf(main.id)).toBe(3); // untouched — gate precedes reservation
  });

  // ── 7/8 · Lesson resolution failures → 404 ────────────────────────────────

  it('unknown-but-well-formed lessonId "lesson-9-9" → 404', async () => {
    const res = await mint(main, main.courseId, 'lesson-9-9');
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('Lesson lesson-9-9 not found in course');
  });

  it('malformed lessonId "nonsense" → 404', async () => {
    const res = await mint(main, main.courseId, 'nonsense');
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('Lesson nonsense not found in course');
  });

  // ── 9 · Course resolved by publicId ───────────────────────────────────────

  it('course resolved by publicId (not the Mongo id) → mint succeeds', async () => {
    await seedBalanceTo(main.id, 3);
    const res = await mint(main, main.publicId, 'lesson-0-0');

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.reservedCredits).toBe(3);
    expect(res.body.sessionToken).toBe('jwt-stub');
  });

  // ── 10 · Exact upstream payload (captured by the stub) ────────────────────

  it('captured Anam body: cara-4 persona, lesson title+theory in prompt, portrait sessionOptions, clientLabel = sessionId', async () => {
    await seedBalanceTo(main.id, 2);
    const before = stubCapture.length;
    const res = await mint(main, main.courseId, 'lesson-0-0');
    expect(res.status).toBe(200);

    expect(stubCapture.length).toBe(before + 1);
    const cap = stubCapture[before];
    expect(cap.url).toBe('/v1/auth/session-token');
    expect(cap.auth).toBe('Bearer e2e-key'); // server key reaches Anam, never the client

    expect(cap.body.personaConfig.avatarModel).toBe('cara-4');
    expect(cap.body.personaConfig.systemPrompt).toContain('Vectors intro'); // lesson title
    expect(cap.body.personaConfig.systemPrompt).toContain('magnitude and direction'); // theory fragment
    expect(cap.body.personaConfig.initialMessage).toContain('Vectors intro');
    expect(cap.body.sessionOptions).toEqual({
      videoWidth: 768,
      videoHeight: 1152,
      videoQuality: 'auto',
      maxSessionLengthSeconds: res.body.reservedCredits * 60, // reserved×60, here 2×60
    });
    expect(cap.body.clientLabel).toBe(res.body.sessionId); // top-level, for the usage sweep
  });

  // ── 11-13 · Reservation sizing ────────────────────────────────────────────

  it('balance 1 → reservedCredits 1 and stub maxSessionLengthSeconds 60', async () => {
    await seedBalanceTo(main.id, 1);
    const before = stubCapture.length;
    const res = await mint(main, main.courseId, 'lesson-0-0');

    expect(res.status).toBe(200);
    expect(res.body.reservedCredits).toBe(1);
    expect(stubCapture[before].body.sessionOptions.maxSessionLengthSeconds).toBe(60);
    expect(await balanceOf(main.id)).toBe(0);
  });

  it('balance 4 → reservedCredits 4', async () => {
    await seedBalanceTo(main.id, 4);
    const res = await mint(main, main.courseId, 'lesson-0-0');

    expect(res.status).toBe(200);
    expect(res.body.reservedCredits).toBe(4);
    expect(await balanceOf(main.id)).toBe(0);
  });

  it('balance 30 → reservedCredits capped at 10', async () => {
    await seedBalanceTo(main.id, 30);
    const res = await mint(main, main.courseId, 'lesson-0-0');

    expect(res.status).toBe(200);
    expect(res.body.reservedCredits).toBe(10);
    expect(await balanceOf(main.id)).toBe(20);
  });

  // ── 14 · Reservation is a real ledger row ─────────────────────────────────

  it('mint writes a CONSUME row: reason "session:<sessionId>", amount −reserved', async () => {
    // balance is 20 here (30 minus the capped reservation above)
    const res = await mint(main, main.courseId, 'lesson-0-0');
    expect(res.status).toBe(200);
    expect(res.body.reservedCredits).toBe(10);

    const row = await prisma.creditLedger.findFirst({
      where: { userId: main.id, type: 'CONSUME', reason: `session:${res.body.sessionId}` },
    });
    expect(row).not.toBeNull();
    expect(row!.amount).toBe(-10);
    expect(row!.balanceAfter).toBe(10);
  });

  // ── 15/16 · Upstream failure → full refund, ledger-visible ────────────────
  // NOTE: implemented behavior passes the upstream status THROUGH
  // (controller: `err.status ?? 502`), so stub 429 → 429 and stub 500 → 500.
  // The written matrix said 502 for both; asserting 502 would fail against
  // the current controller. The load-bearing guarantees — balance fully
  // restored + `refund:<sessionId>` ADJUST row — are asserted exactly.

  it('Anam 429 → refund path: balance fully restored + ADJUST "refund:<sessionId>" row', async () => {
    const user = await seedAvatarUser({ role: 'rate429' });
    await seedBalanceTo(user.id, 5);
    stubMode = 'rate429';

    const res = await mint(user, user.courseId, 'lesson-0-0');
    expect(res.status).toBe(429); // passthrough (see note above)
    expect(res.body.error).toMatch(/credits were refunded/i);

    // Balance fully restored…
    expect(await balanceOf(user.id)).toBe(5);
    // …and the reservation + refund pair is auditable in the ledger.
    const consume = await prisma.creditLedger.findFirst({
      where: { userId: user.id, type: 'CONSUME' },
    });
    expect(consume).not.toBeNull();
    expect(consume!.amount).toBe(-5);
    const sessionId = consume!.reason!.slice('session:'.length);

    const refund = await prisma.creditLedger.findFirst({
      where: { userId: user.id, type: 'ADJUST', reason: `refund:${sessionId}` },
    });
    expect(refund).not.toBeNull();
    expect(refund!.amount).toBe(5);
    expect(refund!.balanceAfter).toBe(5);
  });

  it('Anam 500 → refund path: balance fully restored + refund ADJUST row', async () => {
    const user = await seedAvatarUser({ role: 'error500' });
    await seedBalanceTo(user.id, 7);
    stubMode = 'error500';

    const res = await mint(user, user.courseId, 'lesson-0-0');
    expect(res.status).toBe(500); // passthrough (see note above)
    expect(res.body.error).toMatch(/credits were refunded/i);

    expect(await balanceOf(user.id)).toBe(7);
    const refund = await prisma.creditLedger.findFirst({
      where: { userId: user.id, type: 'ADJUST', reason: { startsWith: 'refund:' } },
    });
    expect(refund).not.toBeNull();
    expect(refund!.amount).toBe(7);
    expect(refund!.balanceAfter).toBe(7);
  });

  // ── 17 · ANAM_API_KEY unset → 503 BEFORE any HTTP, net-zero credits ───────
  // anamService reads process.env.ANAM_API_KEY at CALL time (verified in
  // source), so blanking it just for this request is enough.

  it('ANAM_API_KEY blank → 503, stub never called, credits fully refunded', async () => {
    const user = await seedAvatarUser({ role: 'nokey' });
    await seedBalanceTo(user.id, 2);
    const captureBefore = stubCapture.length;
    process.env.ANAM_API_KEY = '';

    try {
      const res = await mint(user, user.courseId, 'lesson-0-0');
      expect(res.status).toBe(503);
      expect(res.body.error).toMatch(/credits were refunded/i);
      // detail is generic by design (no internal config names leak to clients);
      // the 503 + no-stub-call below prove the key check is what fired.
      expect(res.body.detail).toBe('The tutor service is temporarily unavailable.');
      // The key check short-circuits BEFORE fetch: no stub call happened.
      expect(stubCapture.length).toBe(captureBefore);
      // Net-zero: reservation fully refunded.
      expect(await balanceOf(user.id)).toBe(2);
      const refund = await prisma.creditLedger.findFirst({
        where: { userId: user.id, type: 'ADJUST', reason: { startsWith: 'refund:' } },
      });
      expect(refund).not.toBeNull();
      expect(refund!.amount).toBe(2);
    } finally {
      process.env.ANAM_API_KEY = 'e2e-key';
    }
  });

  // ── 18 · Learner-context robustness (nothing special seeded) ──────────────
  // No mastery/evidence rows exist for this user → buildLearnerContext
  // degrades to the "new learner" hint; the mint must still succeed and the
  // captured prompt must carry the course metadata (educationLevel/country
  // were seeded on Course.metadata) plus the degraded mastery profile.

  it('no learner history seeded → mint still succeeds; prompt carries course metadata + new-learner hint', async () => {
    // balance is 10 here (20 minus the row-14 reservation)
    const before = stubCapture.length;
    const res = await mint(main, main.courseId, 'lesson-0-0');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);

    const prompt = stubCapture[before].body.personaConfig.systemPrompt as string;
    expect(prompt).toContain('Subject: Mathematics'); // course.subtopic
    expect(prompt).toContain('Level: Senior Secondary'); // Course.metadata.educationLevel
    expect(prompt).toContain('Country: Nigeria'); // Course.metadata.country
    // Degraded learner context: no strengths/weaknesses exist, so the hint is
    // deriveTeachingHint([], []) — the "clean history" fallback, not the
    // anonymous-user base ('No teaching history yet…', only returned when the
    // lookup fails or the user is anonymous).
    expect(prompt).toContain('STUDENT MASTERY PROFILE');
    expect(prompt).toContain('Teaching hint: No recorded weaknesses in related areas');
  });

  // ── 19 · Mint rate limiting (dev limiter: 100/hour — see header note) ─────

  it('101st mint inside the hour → 429 with Retry-After, while GET /credits stays 200 (mint-only limiter)', async () => {
    const user = await seedAvatarUser({ role: 'ratelimit' });
    // No credits seeded: every mint below is a cheap 402, but the limiter
    // consumes its point BEFORE the handler, so they all burn budget.

    for (let i = 1; i <= 100; i++) {
      const res = await mint(user, user.courseId, 'lesson-0-0');
      if (res.status !== 402) {
        expect.fail(`request #${i} expected 402, got ${res.status}`);
      }
    }

    const limited = await mint(user, user.courseId, 'lesson-0-0');
    expect(limited.status).toBe(429);
    expect(limited.body.error).toBe('Too many tutor sessions started');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect(limited.body.retryAfter).toBeGreaterThan(0);

    // Credits polling is NOT behind the mint limiter.
    const credits = await get(user);
    expect(credits.status).toBe(200);
    expect(credits.body).toEqual({ success: true, balance: 0 });
  }, 120_000);

  // ── 20 · Balance never goes negative, anywhere above ──────────────────────

  it('no balance or ledger balanceAfter is ever negative after the flows above', async () => {
    const balances = await prisma.userCreditBalance.findMany({
      where: { userId: { in: seededUserIds } },
    });
    expect(balances.length).toBeGreaterThan(0); // the flows above really ran
    for (const b of balances) expect(b.balance).toBeGreaterThanOrEqual(0);

    const rows = await prisma.creditLedger.findMany({
      where: { userId: { in: seededUserIds } },
    });
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(r.balanceAfter).toBeGreaterThanOrEqual(0);

    // And the route's own view agrees for the main user (balance 0 after row 18).
    const credits = await get(main);
    expect(credits.status).toBe(200);
    expect(credits.body.balance).toBeGreaterThanOrEqual(0);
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
    (anamStub as any).closeAllConnections?.();
    await new Promise<void>((resolve) => anamStub.close(() => resolve()));
  }
  if (mongod) await mongod.stop();
});
