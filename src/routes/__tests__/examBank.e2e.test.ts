/**
 * END-TO-END HTTP suite for the exam question bank API — the acceptance gate
 * before any client integration (spec: docs/EXAM_BANK_INTEGRATION_PLAN.md).
 *
 * Surface under test (REAL routes, REAL middleware, REAL Prisma — no mocks):
 *   GET  /api/v2/exams                     — public catalog of active banks
 *   POST /api/v2/quiz/generate-from-bank   — quiz from real bank questions (auth)
 *
 * Boot strategy (follows jerry.foundation.e2e.test.ts — "mount the router
 * directly, skip server bootstrap"):
 *   - A REAL MongoDB runs in-process via mongodb-memory-server (binary pinned
 *     to the copy already cached at ~/.cache/mongodb-binaries so nothing is
 *     downloaded). DATABASE_URL is rewritten BEFORE @/config/db/prisma is
 *     imported — the PrismaClient snapshots the URL at construction — which
 *     is why every import below is dynamic, after the env override.
 *     This also fully isolates the suite from the parallel 'nysed-released'
 *     ingest: it writes to a different database entirely.
 *   - The real v2 router chain is mounted on a fresh Express app with
 *     express.json (same parser config as src/server.ts), so JSON-body
 *     validation + parse-error behavior match production.
 *
 * Auth strategy (REAL frontendSessionAuth, no middleware mocking):
 *   - A real User row is created via Prisma; requests carry a JWT minted with
 *     ENV.JWT_SECRET in the exact payload shape the middleware verifies
 *     ({ user: { id, email, name } }). Unauthenticated / garbage-token /
 *     expired-token / unknown-user cases run through the real middleware too.
 *
 * Data hygiene: every seeded slug/contentHash/email carries the 'e2etest-'
 * prefix and is deleted in afterAll, where the suite also verifies zero
 * leftover rows and that the catalog is empty again after cleanup.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import express from 'express';
import type { Express } from 'express';

// ── Infra boot (must precede ANY module that transitively loads Prisma) ──────
// tsc targets CommonJS (no top-level await), so the DATABASE_URL-rewrite trick
// runs in this root-level beforeAll: dynamic imports AFTER the env rewrite,
// type-only `typeof import(...)` annotations (which never execute) above it.
let prisma: typeof import('@/config/db/prisma').default;
let v2Router: typeof import('@/routes/api/v2').default;
let ENV: typeof import('@/validations/envSchema').ENV;
let invalidateExamBankCache: typeof import('@/services/examBank/bankService').invalidateExamBankCache;
let mongod: MongoMemoryReplSet;
// Fresh app: real v2 router chain + the same JSON parser config as server.ts.
let app: Express;

beforeAll(async () => {
  mongod = await MongoMemoryReplSet.create({
    binary: { version: '5.0.28' }, // pinned to the binary cached in ~/.cache
    // Prisma's deleteMany/createMany wrap transactions → Mongo must be a
    // replica set, exactly like the production deployment. One member is enough.
    // wiredTiger is required: the default ephemeralForTest engine rejects the
    // majority read concern Prisma's transactions use (error 148).
    replSet: { count: 1, storageEngine: 'wiredTiger' },
    // cold binary/machine can exceed the default 10s instance start timeout
    instanceOpts: [{ launchTimeout: 60000 }],
  });
  process.env.DATABASE_URL = mongod.getUri('learnrithm-exambank-e2e');

  // Relative specifiers built at runtime (not literal '@/…'): tsc under
  // module node16 refuses path-aliased AND extension-less literal relative
  // dynamic imports in this file; vite resolves these two-levels-up paths at
  // runtime fine. Same target files the controller imports → same module
  // instances, so cache invalidation below actually clears the count cache.
  const [prismaMod, routerMod, envMod, bankMod] = await Promise.all(
    (
      [
        '../../config/db/prisma',
        '../../routes/api/v2',
        '../../validations/envSchema',
        '../../services/examBank/bankService',
      ] as const
    ).map((s) => import(/* @vite-ignore */ s)),
  );
  prisma = prismaMod.default;
  v2Router = routerMod.default;
  ENV = envMod.ENV;
  invalidateExamBankCache = bankMod.invalidateExamBankCache;

  app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use('/api/v2', v2Router);
}, 240_000);

// ─── Fixtures ────────────────────────────────────────────────────────────────

const SLUG_MAIN = 'e2etest-main';
const SLUG_SMALL = 'e2etest-small'; // exactly 6 questions — availability/shuffle tests
const SLUG_BIG = 'e2etest-sixty';
const SLUG_INACTIVE = 'e2etest-inactive';
const SUB_ALG = 'e2etest-algebra';
const SUB_BIO = 'e2etest-biology';
const HASH_PREFIX = 'e2etest-hash-';

const unique = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const userEmail = `e2etest-exambank-${unique()}@test.com`;

/** A question whose text is adversarial for JSON/transport round-trips. */
const SPECIAL = {
  question: `If "a" = ¼ and b = ½, what's a+b — <em>really</em>? 🚀`,
  options: [`It's ¾ 🚀`, `He said "one"`, `2 < 3 & 4 > 1`, `√2 ≈ 1.414`],
  correctAnswer: `It's ¾ 🚀`,
  explanation: `¼ + ½ = ¾ — don't let "quotes" & <tags> scare you 📚`,
};

interface SeedQ {
  marker: string;
  examSlug: string;
  subjectId?: string | null;
  year?: string | null;
  question?: string;
  options?: string[];
  correctAnswer?: string;
  explanation?: string;
}

function questionRow(sq: SeedQ) {
  return {
    examSlug: sq.examSlug,
    subjectId: sq.subjectId ?? null,
    year: sq.year ?? null,
    language: 'en',
    question: sq.question ?? `(${sq.marker}) If ${sq.marker.length}x = 12, what is x?`,
    options: sq.options ?? ['2', '3', '4', '6'],
    correctAnswer: sq.correctAnswer ?? '3',
    explanation: sq.explanation ?? `Explanation for ${sq.marker}.`,
    difficulty: 'medium',
    sourceDataset: 'e2etest',
    sourceRef: sq.marker,
    contentHash: `${HASH_PREFIX}${sq.marker}`,
  };
}

// MAIN pool: 8× algebra/2024 + 2× algebra/2025 + 4× biology/2025 = 14 rows.
// (Note: omitting subjectId/year on the API does NOT mean "rows with NULL
// subject/year" — it means "every row of the exam". Hence the dedicated
// 6-question SMALL exam below for availability/shuffle semantics.)
const MAIN_QUESTIONS: SeedQ[] = [
  ...Array.from({ length: 8 }, (_, i) => ({
    marker: `A0${i + 1}`,
    examSlug: SLUG_MAIN,
    subjectId: SUB_ALG,
    year: '2024',
  })),
  { marker: 'A11', examSlug: SLUG_MAIN, subjectId: SUB_ALG, year: '2025' },
  { marker: 'A12', examSlug: SLUG_MAIN, subjectId: SUB_ALG, year: '2025' },
  ...Array.from({ length: 4 }, (_, i) => ({
    marker: `B0${i + 1}`,
    examSlug: SLUG_MAIN,
    subjectId: SUB_BIO,
    year: '2025',
  })),
];

// SMALL pool: exactly 6 rows, the 6th being the special-chars question.
const SMALL_QUESTIONS: SeedQ[] = [
  ...Array.from({ length: 5 }, (_, i) => ({
    marker: `S0${i + 1}`,
    examSlug: SLUG_SMALL,
  })),
  { ...SPECIAL, marker: 'S06', examSlug: SLUG_SMALL },
];

// BIG pool: 60 unfiltered questions (clamp test).
const BIG_QUESTIONS: SeedQ[] = Array.from({ length: 60 }, (_, i) => ({
  marker: `M${String(i + 1).padStart(2, '0')}`,
  examSlug: SLUG_BIG,
}));

// INACTIVE pool: questions exist, but the exam row is isActive:false.
const INACTIVE_QUESTIONS: SeedQ[] = [
  { marker: 'X01', examSlug: SLUG_INACTIVE },
  { marker: 'X02', examSlug: SLUG_INACTIVE },
];

let token = '';

/** Idempotent hard-reset of every prefixed row this suite may own. */
async function purgeE2ETestRows() {
  await prisma.examBankQuestion.deleteMany({
    where: { contentHash: { startsWith: HASH_PREFIX } },
  });
  await prisma.examBankQuestion.deleteMany({
    where: { examSlug: { startsWith: 'e2etest-' } },
  });
  await prisma.examBankExam.deleteMany({
    where: { slug: { startsWith: 'e2etest-' } },
  });
  await prisma.user.deleteMany({ where: { email: userEmail } });
  invalidateExamBankCache();
}

// ─── 1 · Catalog on an EMPTY bank (runs before any seeding) ──────────────────

describe('Exam bank API — E2E (real routes · real Prisma · in-memory MongoDB)', () => {
  describe('GET /api/v2/exams on an empty bank', () => {
    it('returns 200 { success: true, data: [] } with no auth needed', async () => {
      const res = await request(app).get('/api/v2/exams');

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ success: true, data: [] });
    });
  });

  // ─── 2 · Seeded surface ────────────────────────────────────────────────────
  describe('seeded bank', () => {
    beforeAll(async () => {
      await purgeE2ETestRows(); // idempotent re-runs

      const now = new Date();
      const user = await prisma.user.create({
        data: {
          email: userEmail,
          name: 'Exam Bank E2E',
          method: 'email',
          plan: 'free',
          isVerified: true,
          archived: false,
          createdAt: now,
          lastLogin: now,
          revenuecatEntitlements: [],
        },
      });
      token = jwt.sign(
        { user: { id: user.id, email: userEmail, name: 'Exam Bank E2E' } },
        ENV.JWT_SECRET,
        { expiresIn: '1h' },
      );

      await prisma.examBankExam.create({
        data: {
          slug: SLUG_MAIN,
          name: 'E2E Test Exam',
          category: 'secondary',
          region: 'US',
          subjects: [
            { id: SUB_ALG, name: 'Algebra' },
            { id: SUB_BIO, name: 'Biology' },
          ],
          years: ['2024', '2025'],
          source: 'e2etest',
          license: 'test',
          isActive: true,
        },
      });
      await prisma.examBankExam.create({
        data: {
          slug: SLUG_SMALL,
          name: 'E2E Small Bank',
          category: 'secondary',
          region: 'EU',
          subjects: [],
          years: [],
          source: 'e2etest',
          license: 'test',
          isActive: true,
        },
      });
      await prisma.examBankExam.create({
        data: {
          slug: SLUG_BIG,
          name: 'E2E Big Bank',
          category: 'undergraduate',
          region: null, // nullable-region coverage
          subjects: [],
          years: [],
          source: 'e2etest',
          license: 'test',
          isActive: true,
        },
      });
      await prisma.examBankExam.create({
        data: {
          slug: SLUG_INACTIVE,
          name: 'E2E Retired Exam',
          category: 'secondary',
          region: 'US',
          subjects: [{ id: SUB_ALG, name: 'Algebra' }],
          years: ['2024'],
          source: 'e2etest',
          license: 'test',
          isActive: false,
        },
      });

      const rows = [
        ...MAIN_QUESTIONS,
        ...SMALL_QUESTIONS,
        ...BIG_QUESTIONS,
        ...INACTIVE_QUESTIONS,
      ].map(questionRow);
      await Promise.all(
        rows.map((data) => prisma.examBankQuestion.create({ data })),
      );

      // Seeded behind the catalog's 5-minute count cache — force a recount.
      invalidateExamBankCache();
    }, 60000);

    afterAll(async () => {
      await purgeE2ETestRows();

      // Cleanup verification #1: no prefixed rows survive in the DB.
      const [exams, questions, users] = await Promise.all([
        prisma.examBankExam.count({ where: { slug: { startsWith: 'e2etest-' } } }),
        prisma.examBankQuestion.count({
          where: { contentHash: { startsWith: HASH_PREFIX } },
        }),
        prisma.user.count({ where: { email: userEmail } }),
      ]);
      expect(exams).toBe(0);
      expect(questions).toBe(0);
      expect(users).toBe(0);

      // Cleanup verification #2: the catalog is empty again after cleanup.
      const res = await request(app).get('/api/v2/exams');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ success: true, data: [] });
    });

    /** Authenticated POST helper. */
    function post(body: unknown, bearer?: string) {
      const req = request(app).post('/api/v2/quiz/generate-from-bank');
      if (bearer !== undefined) req.set('Authorization', bearer);
      else if (token) req.set('Authorization', `Bearer ${token}`);
      return req.send(body as object);
    }

    // ── Catalog ──────────────────────────────────────────────────────────────

    it('GET /exams returns exactly the ACTIVE exams, sorted by name, with parsed subjects, years and live question counts', async () => {
      const res = await request(app).get('/api/v2/exams');

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      // Own private DB → the catalog is EXACTLY our three active exams (the
      // isActive:false exam must not appear), in localeCompare(name) order.
      expect(res.body.data).toEqual([
        {
          slug: SLUG_BIG,
          name: 'E2E Big Bank',
          category: 'undergraduate',
          region: null,
          subjects: [], // Json column parsed to an array, not a raw string
          years: [],
          questionCount: 60,
        },
        {
          slug: SLUG_SMALL,
          name: 'E2E Small Bank',
          category: 'secondary',
          region: 'EU',
          subjects: [],
          years: [],
          questionCount: 6,
        },
        {
          slug: SLUG_MAIN,
          name: 'E2E Test Exam',
          category: 'secondary',
          region: 'US',
          subjects: [
            { id: SUB_ALG, name: 'Algebra' },
            { id: SUB_BIO, name: 'Biology' },
          ],
          years: ['2024', '2025'],
          questionCount: 14, // 8 + 2 + 4 seeded rows
        },
      ]);
    });

    // ── Auth gate (real frontendSessionAuth) ────────────────────────────────

    it('POST generate-from-bank without Authorization → 401', async () => {
      const res = await post({ examSlug: SLUG_MAIN }, '');

      expect(res.status).toBe(401);
      expect(res.body.error).toMatch(/authentication required/i);
    });

    it('POST generate-from-bank with a garbage bearer token → 401', async () => {
      const res = await post({ examSlug: SLUG_MAIN }, 'Bearer not-a-real-jwt');

      expect(res.status).toBe(401);
      expect(res.body.error).toMatch(/invalid session token/i);
    });

    it('POST generate-from-bank with an expired token → 401 Session expired', async () => {
      const expired = jwt.sign(
        {
          user: { id: 'irrelevant', email: userEmail },
          exp: Math.floor(Date.now() / 1000) - 3600,
        },
        ENV.JWT_SECRET,
      );
      const res = await post({ examSlug: SLUG_MAIN }, `Bearer ${expired}`);

      expect(res.status).toBe(401);
      expect(res.body.error).toMatch(/session expired/i);
    });

    it('POST generate-from-bank with a valid token for an unknown user → 401', async () => {
      // KNOWN PRODUCT BUG (reported, not fixed here — auth middleware is
      // outside this suite's allowed edit list): if the signed id is NOT a
      // well-formed ObjectId, prisma.user.findUnique throws
      // "Inconsistent column data: Malformed ObjectID" and the middleware
      // returns 500 'Authentication failed' instead of 401. We use a
      // well-formed-but-nonexistent ObjectId to exercise the intended path.
      const ghost = jwt.sign(
        { user: { id: 'a1b2c3d4e5f6a7b8c9d0e1f2' } }, // valid 24-hex ObjectId, never seeded
        ENV.JWT_SECRET,
        { expiresIn: '1h' },
      );
      const res = await post({ examSlug: SLUG_MAIN }, `Bearer ${ghost}`);

      expect(res.status).toBe(401);
      expect(res.body.error).toMatch(/user not found/i);
    });

    // ── Happy path: full response contract ──────────────────────────────────

    it('generates a quiz with the exact canonical contract (topic string, time estimate, question keys, meta)', async () => {
      const res = await post({
        examSlug: SLUG_MAIN,
        subjectId: SUB_ALG,
        year: '2024',
        questionCount: 4,
        shuffle: false,
      });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);

      const data = res.body.data;
      expect(Object.keys(data).sort()).toEqual([
        'difficulty',
        'estimatedTimeMinutes',
        'meta',
        'questions',
        'topic',
      ]);

      // Topic format: `${examName}${subjectName ? ' — '+subjectName : ''}${year ? ' ('+year+')' : ''}`
      expect(data.topic).toBe('E2E Test Exam — Algebra (2024)');
      expect(data.difficulty).toBe('medium');
      expect(data.estimatedTimeMinutes).toBe(Math.ceil(4 * 1.5)); // 6
      expect(data.meta).toEqual({
        examSlug: SLUG_MAIN,
        subjectId: SUB_ALG,
        year: '2024',
      });

      expect(data.questions).toHaveLength(4);
      for (const q of data.questions) {
        // EXACTLY the four canonical keys — no provenance leak
        // (sourceDataset / contentHash / timesAnswered / sourceRef / id …).
        expect(Object.keys(q).sort()).toEqual([
          'correctAnswer',
          'explanation',
          'options',
          'question',
        ]);
        expect(Array.isArray(q.options)).toBe(true);
        expect(q.options.every((o: unknown) => typeof o === 'string')).toBe(true);
        expect(q.options.length).toBeGreaterThan(1);
        expect(q.correctAnswer).toBeTypeOf('string');
        // The correct answer must be one of the offered options.
        expect(q.options).toContain(q.correctAnswer);
        // Filter actually applied: algebra/2024 pool markers are A01..A08.
        expect(q.question).toMatch(/^\(A0\d\)/);
      }
      // No duplicate questions.
      const texts = data.questions.map((q: { question: string }) => q.question);
      expect(new Set(texts).size).toBe(4);
    });

    it('topic degrades cleanly with no subject and no year', async () => {
      const res = await post({ examSlug: SLUG_BIG, questionCount: 3, shuffle: false });

      expect(res.status).toBe(200);
      expect(res.body.data.topic).toBe('E2E Big Bank'); // no em-dash, no year
      expect(res.body.data.meta).toEqual({
        examSlug: SLUG_BIG,
        subjectId: null,
        year: null,
      });
      expect(res.body.data.estimatedTimeMinutes).toBe(Math.ceil(3 * 1.5));
    });

    // ── Body validation → 400 ────────────────────────────────────────────────

    it('missing examSlug → 400 examSlug is required', async () => {
      const res = await post({});

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        success: false,
        message: 'examSlug is required',
      });
    });

    it('whitespace-only examSlug → 400 (trimmed to empty)', async () => {
      const res = await post({ examSlug: '   ' });

      expect(res.status).toBe(400);
      expect(res.body.message).toBe('examSlug is required');
    });

    it('non-string examSlug (number) → 400', async () => {
      const res = await post({ examSlug: 123 });

      expect(res.status).toBe(400);
      expect(res.body.message).toBe('examSlug is required');
    });

    it.each([
      [
        'a JSON string body',
        '"e2etest-main"',
        // body-parser strict mode rejects top-level scalars itself (400).
      ],
      [
        'a JSON array body',
        '["e2etest-main"]',
        // arrays pass the parser and are rejected by the controller.
      ],
    ])('non-object body (%s) → 400, never a 500', async (_label: string, raw: string) => {
      const res = await request(app)
        .post('/api/v2/quiz/generate-from-bank')
        .set('Authorization', `Bearer ${token}`)
        .set('Content-Type', 'application/json')
        .send(raw);

      expect(res.status).toBe(400);
    });

    it.each([0, -1, 2.5, 'ten'].map((v) => [JSON.stringify(v), v]))(
      'questionCount %s → 400 positive-integer error',
      async (_label, value) => {
        const res = await post({ examSlug: SLUG_MAIN, questionCount: value });

        expect(res.status).toBe(400);
        expect(res.body).toMatchObject({
          success: false,
          message: 'questionCount must be a positive integer',
        });
      },
    );

    it('malformed JSON body → 400 from the express parser (not 500)', async () => {
      const res = await request(app)
        .post('/api/v2/quiz/generate-from-bank')
        .set('Authorization', `Bearer ${token}`)
        .set('Content-Type', 'application/json')
        .send('{"examSlug": "e2etest-main", broken');

      expect(res.status).toBe(400);
    });

    // ── 404 paths ────────────────────────────────────────────────────────────

    it('unknown examSlug → 404 Exam not found', async () => {
      const res = await post({ examSlug: 'e2etest-does-not-exist' });

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ success: false, message: 'Exam not found' });
    });

    it('isActive:false exam (with questions in the DB) → 404 Exam not found', async () => {
      const res = await post({ examSlug: SLUG_INACTIVE });

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ success: false, message: 'Exam not found' });
    });

    it('valid exam + subject, but a year with zero questions → 404 No questions available', async () => {
      const res = await post({
        examSlug: SLUG_MAIN,
        subjectId: SUB_ALG,
        year: '1999',
      });

      expect(res.status).toBe(404);
      expect(res.body).toEqual({
        success: false,
        message: 'No questions available for this exam/filter',
      });
    });

    // ── Count semantics ─────────────────────────────────────────────────────

    it('requests 10 with only 6 available → 200 with exactly those 6, estimate from 6', async () => {
      const res = await post({
        examSlug: SLUG_SMALL,
        questionCount: 10,
        shuffle: false,
      });

      expect(res.status).toBe(200);
      expect(res.body.data.questions).toHaveLength(6);
      expect(res.body.data.estimatedTimeMinutes).toBe(Math.ceil(6 * 1.5)); // 9
      expect(res.body.data.topic).toBe('E2E Small Bank');
      for (const q of res.body.data.questions) {
        expect(q.question).toMatch(/^\(S0\d\)|🚀/); // the whole SMALL pool
      }
    });

    it('questionCount explicitly null → default 10 honored', async () => {
      const res = await post({ examSlug: SLUG_BIG, questionCount: null, shuffle: false });

      expect(res.status).toBe(200);
      expect(res.body.data.questions).toHaveLength(10);
      expect(res.body.data.estimatedTimeMinutes).toBe(15); // ceil(10 * 1.5)
    });

    it('60-question bank + questionCount 100 → clamped to exactly 50, estimate 75', async () => {
      const res = await post({ examSlug: SLUG_BIG, questionCount: 100 });

      expect(res.status).toBe(200);
      expect(res.body.data.questions).toHaveLength(50);
      expect(res.body.data.estimatedTimeMinutes).toBe(Math.ceil(50 * 1.5)); // 75
      const texts = res.body.data.questions.map(
        (q: { question: string }) => q.question,
      );
      expect(new Set(texts).size).toBe(50); // no duplicates while clamping
    });

    // ── Shuffle semantics ───────────────────────────────────────────────────

    it('shuffle:false twice → byte-identical question order, special-chars row intact', async () => {
      const first = await post({ examSlug: SLUG_SMALL, shuffle: false });
      const second = await post({ examSlug: SLUG_SMALL, shuffle: false });

      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(first.body.data.questions).toHaveLength(6);
      expect(first.body.data.questions).toEqual(second.body.data.questions);

      // Quotes / emoji / angle brackets / unicode round-trip untouched.
      const special = first.body.data.questions.find((q: { question: string }) =>
        q.question.includes('🚀'),
      );
      expect(special).toBeDefined();
      expect(special).toEqual(SPECIAL);
      expect(special.options).toContain(special.correctAnswer);
    });

    it('default shuffle twice → identical membership set (order-free comparison)', async () => {
      // Default count (10) ≥ pool size (6) → every call returns the full pool,
      // so membership must be identical even though order is randomized.
      const first = await post({ examSlug: SLUG_SMALL }); // shuffle defaults to true
      const second = await post({ examSlug: SLUG_SMALL });

      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(first.body.data.questions).toHaveLength(6);
      const sort = (qs: { question: string }[]) =>
        qs.map((q) => q.question).sort();
      expect(sort(second.body.data.questions)).toEqual(
        sort(first.body.data.questions),
      );
    });

    // ── subjectId filter is real, not cosmetic ──────────────────────────────

    it('subjectId filter returns only that subject’s rows (DB-verified by question text)', async () => {
      const res = await post({
        examSlug: SLUG_MAIN,
        subjectId: SUB_ALG,
        questionCount: 50,
        shuffle: false,
      });

      expect(res.status).toBe(200);
      const questions = res.body.data.questions as { question: string }[];
      // 8 (algebra/2024) + 2 (algebra/2025) = every algebra row, nothing else.
      expect(questions).toHaveLength(10);
      expect(res.body.data.topic).toBe('E2E Test Exam — Algebra');

      // Cross-check each returned question against its SOURCE row in the DB.
      const rows = await prisma.examBankQuestion.findMany({
        where: { question: { in: questions.map((q) => q.question) } },
        select: { question: true, subjectId: true, examSlug: true, year: true },
      });
      expect(rows).toHaveLength(10);
      for (const row of rows) {
        expect(row.subjectId).toBe(SUB_ALG);
        expect(row.examSlug).toBe(SLUG_MAIN);
      }
      // And no biology / unfiltered markers leaked into the response.
      for (const q of questions) {
        expect(q.question).toMatch(/^\(A\d\d\)/);
      }
    });
  });
});

// Stop the in-process mongod after everything (including cleanup) has run.
afterAll(async () => {
  // guard: if infra boot failed, mongod was never assigned
  if (mongod) await mongod.stop();
});
