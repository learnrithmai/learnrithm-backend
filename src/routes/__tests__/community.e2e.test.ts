/**
 * Community partner redemption — END-TO-END acceptance suite.
 *
 * Surface under test (REAL routes, REAL middleware, REAL Prisma):
 *   POST /api/v2/subscriptions/redeem-community-code  — user redeem flow
 *     (frontendSessionAuth + communityRedeemRateLimiter + grant logic)
 *   POST/GET/PATCH /api/v2/admin/community-codes      — admin code minting
 *   GET  /api/v2/admin/community-redemptions          — admin redemption audit
 *     (requireAdminKey)
 *
 * Boot strategy (copied from avatar.e2e.mint / examBank.e2e):
 *   - REAL MongoDB in-process via mongodb-memory-server (binary pinned to the
 *     cached 5.0.28, wiredTiger replica set — Prisma transactions need the
 *     majority read concern). DATABASE_URL is rewritten BEFORE
 *     @/config/db/prisma is imported, hence every runtime import is dynamic
 *     inside beforeAll with type-only `typeof import(...)` annotations above.
 *   - The real v2 router chain is mounted on a fresh Express app with the
 *     same express.json config as server.ts, so the REAL frontendSessionAuth,
 *     the REAL communityRedeemRateLimiter and the REAL requireAdminKey all
 *     execute.
 *
 * The ONLY fake: sendPlanStartedEmail, mocked at the module boundary. The
 * redeem route must fire it non-blocking after a successful grant, and the
 * suite asserts exactly one call with the community payload — without any
 * SMTP traffic. (The real module no-ops/log-guards too, but the mock keeps
 * the assertion deterministic.)
 *
 * Data hygiene: every seeded email/code/slug carries the 'e2etest-community'
 * / 'E2ECOMM' / 'e2e-test' prefix and is purged + verified-empty in afterAll.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import express from 'express';
import type { Express } from 'express';

// ── Email stub (the only fake) — hoisted so the vi.mock factory can see it ───
// NOTE: the impl MUST resolve a promise — vi.fn() without one returns
// undefined and the route's non-blocking `.catch(() => {})` would 500.
const emailMock = vi.hoisted(() => ({ send: vi.fn(async (..._args: any[]) => undefined) }));
vi.mock('@/services/email/planStartedEmail', () => ({
  sendPlanStartedEmail: emailMock.send,
  default: emailMock.send,
}));

// ── Infra boot (must precede ANY module that transitively loads Prisma) ──────
let prisma: typeof import('@/config/db/prisma').default;
let v2Router: typeof import('@/routes/api/v2').default;
let ENV: typeof import('@/validations/envSchema').ENV;
let mongod: MongoMemoryReplSet;
// Fresh app: real v2 router chain + the same JSON parser config as server.ts.
let app: Express;

beforeAll(async () => {
  mongod = await MongoMemoryReplSet.create({
    binary: { version: '5.0.28' }, // pinned to the binary cached in ~/.cache
    // Prisma transactions need the majority read concern → replica set.
    replSet: { count: 1, storageEngine: 'wiredTiger' },
    instanceOpts: [{ launchTimeout: 60000 }],
  });
  process.env.DATABASE_URL = mongod.getUri('learnrithm-community-e2e');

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

  // mongodb-memory-server is EMPTY — Prisma unique indexes (CommunityCode.code,
  // CommunityRedemption.userId) only exist after `prisma db push`, which never
  // runs here. The double-redeem 409 depends on the userId unique index, so
  // the suite creates both indexes exactly as db push would.
  await prisma.$runCommandRaw({
    createIndexes: 'CommunityCode',
    indexes: [{ key: { code: 1 }, name: 'code_key', unique: true }],
  });
  await prisma.$runCommandRaw({
    createIndexes: 'CommunityRedemption',
    indexes: [
      { key: { userId: 1 }, name: 'userId_key', unique: true },
      { key: { communitySlug: 1 }, name: 'communitySlug_idx' },
      { key: { code: 1 }, name: 'code_idx' },
    ],
  });
}, 240_000);

afterEach(() => {
  emailMock.send.mockClear();
});

// ─── Fixtures & helpers ──────────────────────────────────────────────────────

const EMAIL_PREFIX = 'e2etest-community-';
const CODE_PREFIX = 'E2ECOMM';
const unique = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

const CODE_OK = `${CODE_PREFIX}-ACADEMY-OK7Q2`;
const CODE_SECOND = `${CODE_PREFIX}-ACADEMY-SEC5M`;
const CODE_EXPIRED = `${CODE_PREFIX}-OLD-EXP4X`;
const CODE_INACTIVE = `${CODE_PREFIX}-OFF-DEA8K`;
const CODE_CAPPED = `${CODE_PREFIX}-CAP-CAP3R`;

const COMMUNITY_NAME = 'E2E Test Academy';
const COMMUNITY_SLUG = 'e2e-test-academy';

interface TestUser {
  id: string;
  email: string;
  token: string;
}


async function seedUser(opts?: { pro?: boolean; expiryMonthsFromNow?: number }): Promise<TestUser> {
  const email = `${EMAIL_PREFIX}${unique()}@test.com`;
  const now = new Date();
  const data: Record<string, any> = {
    email,
    name: `Community E2E ${unique()}`,
    method: 'email',
    plan: 'free',
    isVerified: true,
    archived: false,
    createdAt: now,
    lastLogin: now,
    revenuecatEntitlements: [],
  };
  if (opts?.pro) {
    data.isPro = true;
    data.subscriptionStatus = 'active';
    data.subscriptionPlan = 'charged_yearly';
    const expiry = new Date(now);
    expiry.setUTCMonth(expiry.getUTCMonth() + (opts.expiryMonthsFromNow ?? 24));
    data.subscriptionExpiresAt = expiry;
    data.subscriptionPurchasedAt = new Date(now.getTime() - 180 * 24 * 3600 * 1000);
    data.revenuecatEntitlements = ['pro'];
  }
  const user = await prisma.user.create({ data: data as any });
  const token = jwt.sign(
    { user: { id: user.id, email, name: user.name } },
    ENV.JWT_SECRET,
    { expiresIn: '1h' },
  );
  return { id: user.id, email, token };
}

const redeem = (token?: string, code?: unknown) =>
  request(app)
    .post('/api/v2/subscriptions/redeem-community-code')
    .set(...(token ? (['Authorization', `Bearer ${token}`] as [string, string]) : (['X-No-Auth', '1'] as [string, string])))
    .send(code === undefined ? {} : { code });

const admin = (method: 'get' | 'post' | 'patch', path: string, body?: any, key?: string) =>
  request(app)[method](path)
    .set('x-admin-key', key ?? ENV.JWT_SECRET)
    .send(body);

// ─── Seeded code fixtures (fixed codes for readable failure modes) ───────────
beforeAll(async () => {
  await prisma.communityCode.create({
    data: {
      code: CODE_OK,
      communityName: COMMUNITY_NAME,
      communitySlug: COMMUNITY_SLUG,
      durationMonths: 12,
      maxRedemptions: null,
      active: true,
    },
  });
  await prisma.communityCode.create({
    data: {
      code: CODE_SECOND,
      communityName: COMMUNITY_NAME,
      communitySlug: COMMUNITY_SLUG,
      durationMonths: 12,
      maxRedemptions: null,
      active: true,
    },
  });
  await prisma.communityCode.create({
    data: {
      code: CODE_EXPIRED,
      communityName: COMMUNITY_NAME,
      communitySlug: COMMUNITY_SLUG,
      durationMonths: 12,
      maxRedemptions: null,
      active: true,
      validUntil: new Date(Date.now() - 24 * 3600 * 1000),
    },
  });
  await prisma.communityCode.create({
    data: {
      code: CODE_INACTIVE,
      communityName: COMMUNITY_NAME,
      communitySlug: COMMUNITY_SLUG,
      durationMonths: 12,
      maxRedemptions: null,
      active: false,
    },
  });
  await prisma.communityCode.create({
    data: {
      code: CODE_CAPPED,
      communityName: COMMUNITY_NAME,
      communitySlug: COMMUNITY_SLUG,
      durationMonths: 12,
      maxRedemptions: 1,
      active: true,
    },
  });
}, 120_000);

// ─── Auth + validation gates ─────────────────────────────────────────────────

describe('POST /api/v2/subscriptions/redeem-community-code — gates', () => {
  it('401 when unauthenticated', async () => {
    const res = await redeem(undefined, CODE_OK);
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('Authentication required');
    expect(emailMock.send).not.toHaveBeenCalled();
  });

  it('400 when code is missing or empty', async () => {
    const user = await seedUser();
    const missing = await redeem(user.token);
    expect(missing.status).toBe(400);
    expect(missing.body).toEqual({ error: 'Code is required' });

    const empty = await redeem(user.token, '   ');
    expect(empty.status).toBe(400);
    expect(empty.body.error).toBe('Code is required');
  });

  it('404 INVALID_CODE for an unknown code', async () => {
    const user = await seedUser();
    const res = await redeem(user.token, `${CODE_PREFIX}-GHOST-ZZ9ZZ`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Invalid code', code: 'INVALID_CODE' });
  });

  it('403 CODE_INACTIVE when the code was deactivated', async () => {
    const user = await seedUser();
    const res = await redeem(user.token, CODE_INACTIVE);
    expect(res.status).toBe(403);
    expect(res.body).toEqual({
      error: 'This code is no longer active',
      code: 'CODE_INACTIVE',
    });
  });

  it('403 CODE_EXPIRED when validUntil has passed', async () => {
    const user = await seedUser();
    const res = await redeem(user.token, CODE_EXPIRED);
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'This code has expired', code: 'CODE_EXPIRED' });
  });

  it('403 CODE_CAP_REACHED when maxRedemptions is exhausted', async () => {
    const holder = await seedUser();
    const outsider = await seedUser();
    await prisma.communityRedemption.create({
      data: {
        userId: holder.id,
        email: holder.email,
        code: CODE_CAPPED,
        communitySlug: COMMUNITY_SLUG,
        communityName: COMMUNITY_NAME,
      },
    });

    const res = await redeem(outsider.token, CODE_CAPPED);
    expect(res.status).toBe(403);
    expect(res.body).toEqual({
      error: 'This code has reached its limit',
      code: 'CODE_CAP_REACHED',
    });
    // The cap-blocked attempt must not grant anything.
    const outsiderRow = await prisma.user.findUnique({ where: { id: outsider.id } });
    expect(outsiderRow?.isPro).not.toBe(true);
    expect(await prisma.communityRedemption.count({ where: { userId: outsider.id } })).toBe(0);
  });
});

// ─── Success grant ───────────────────────────────────────────────────────────

describe('POST /api/v2/subscriptions/redeem-community-code — grant', () => {
  it('grants 12 months of Pro to a free user, writes the redemption row, fires the email once', async () => {
    const user = await seedUser();
    const before = new Date();
    const res = await redeem(user.token, CODE_OK);
    const after = new Date();

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.community).toEqual({ name: COMMUNITY_NAME, slug: COMMUNITY_SLUG });
    expect(res.body.plan).toBe('charged_yearly');
    expect(res.body.extended).toBe(false);
    expect(res.body.planEndsAt).toBe(res.body.expiresAt);

    const expiresAt = new Date(res.body.expiresAt);
    const expectedLoose = new Date(before);
    expectedLoose.setUTCMonth(expectedLoose.getUTCMonth() + 12);
    const expectedHi = new Date(after);
    expectedHi.setUTCMonth(expectedHi.getUTCMonth() + 12);
    expect(expiresAt.getTime()).toBeGreaterThanOrEqual(expectedLoose.getTime() - 5000);
    expect(expiresAt.getTime()).toBeLessThanOrEqual(expectedHi.getTime() + 5000);

    // User grant fields
    const dbUser = await prisma.user.findUnique({ where: { id: user.id } });
    expect(dbUser?.isPro).toBe(true);
    expect(dbUser?.subscriptionStatus).toBe('active');
    expect(dbUser?.subscriptionPlan).toBe('charged_yearly');
    // plan too — the web video gate reads User.plan via get-country-plan
    // ('free' → paywall). Live-caught 2026-11-07.
    expect(dbUser?.plan).toBe('charged_yearly');
    expect(dbUser?.subscriptionExpiresAt?.getTime()).toBe(expiresAt.getTime());
    expect(dbUser?.subscriptionPurchasedAt).toBeTruthy(); // stamped — was NOT Pro
    expect(dbUser?.revenuecatEntitlements).toContain('pro');
    expect(dbUser?.partnerCommunity).toBe(COMMUNITY_NAME);
    expect(dbUser?.partnerCommunitySlug).toBe(COMMUNITY_SLUG);
    expect(dbUser?.partnerRedeemedAt).toBeTruthy();

    // Redemption log row
    const row = await prisma.communityRedemption.findUnique({ where: { userId: user.id } });
    expect(row).toBeTruthy();
    expect(row?.email).toBe(user.email);
    expect(row?.code).toBe(CODE_OK);
    expect(row?.communitySlug).toBe(COMMUNITY_SLUG);
    expect(row?.communityName).toBe(COMMUNITY_NAME);
    expect(row?.redeemedAt).toBeTruthy();

    // Email fired exactly once, with the community payload.
    expect(emailMock.send).toHaveBeenCalledTimes(1);
    const payload = emailMock.send.mock.calls[0][0];
    expect(payload).toMatchObject({
      userId: user.id,
      email: user.email,
      planLabel: 'yearly',
      source: 'community',
      communityName: COMMUNITY_NAME,
    });
    expect(payload.planEndsAt).toBeTruthy();
  });

  it('normalizes lowercase input codes', async () => {
    const user = await seedUser();
    const res = await redeem(user.token, CODE_OK.toLowerCase());
    expect(res.status).toBe(200);
    expect(res.body.community.slug).toBe(COMMUNITY_SLUG);
  });

  it('409 ALREADY_REDEEMED on a second redemption (different code), no second email', async () => {
    const user = await seedUser();
    const first = await redeem(user.token, CODE_OK);
    expect(first.status).toBe(200);
    const redeemedAt = first.body.expiresAt;

    emailMock.send.mockClear();
    const second = await redeem(user.token, CODE_SECOND);
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('ALREADY_REDEEMED');
    expect(second.body.error).toBe('You have already redeemed a community code');
    expect(second.body.community).toBe(COMMUNITY_NAME);
    expect(new Date(second.body.redeemedAt).getTime()).toBeGreaterThan(0);

    // 409 is a guard — no new grant, no email.
    expect(emailMock.send).not.toHaveBeenCalled();
    const row = await prisma.communityRedemption.findUnique({ where: { userId: user.id } });
    expect(row?.code).toBe(CODE_OK);
    const dbUser = await prisma.user.findUnique({ where: { id: user.id } });
    expect(new Date(dbUser!.subscriptionExpiresAt!).getTime()).toBe(
      new Date(redeemedAt).getTime(),
    );
  });
});

// ─── Already-Pro extension semantics ─────────────────────────────────────────

describe('POST /api/v2/subscriptions/redeem-community-code — existing Pro', () => {
  it('keeps a LATER paid expiry (extended=true) and never moves purchasedAt', async () => {
    const user = await seedUser({ pro: true, expiryMonthsFromNow: 24 });
    const pre = await prisma.user.findUnique({ where: { id: user.id } });
    const originalExpiry = pre!.subscriptionExpiresAt!;
    const originalPurchasedAt = pre!.subscriptionPurchasedAt!;

    const res = await redeem(user.token, CODE_OK);
    expect(res.status).toBe(200);
    expect(res.body.extended).toBe(true);
    expect(new Date(res.body.expiresAt).getTime()).toBe(originalExpiry.getTime());

    const post = await prisma.user.findUnique({ where: { id: user.id } });
    expect(post!.subscriptionExpiresAt!.getTime()).toBe(originalExpiry.getTime());
    expect(post!.subscriptionPurchasedAt!.getTime()).toBe(originalPurchasedAt.getTime());
    expect(post!.revenuecatEntitlements).toEqual(['pro']); // union, no duplicate
    expect(post!.partnerCommunity).toBe(COMMUNITY_NAME);
    expect(await prisma.communityRedemption.count({ where: { userId: user.id } })).toBe(1);
    expect(emailMock.send).toHaveBeenCalledTimes(1);
  });

  it('extends an EXPIRING-SOON Pro sub to now+12mo (extended=false)', async () => {
    const user = await seedUser({ pro: true, expiryMonthsFromNow: 1 });
    const res = await redeem(user.token, CODE_SECOND);
    expect(res.status).toBe(200);
    expect(res.body.extended).toBe(false);

    const post = await prisma.user.findUnique({ where: { id: user.id } });
    const expected = new Date();
    expected.setUTCMonth(expected.getUTCMonth() + 12);
    expect(Math.abs(post!.subscriptionExpiresAt!.getTime() - expected.getTime())).toBeLessThan(
      60_000,
    );
  });
});

// ─── Admin API ───────────────────────────────────────────────────────────────

describe('/api/v2/admin/community-codes + community-redemptions', () => {
  it('403 without the admin key', async () => {
    const res = await admin('get', '/api/v2/admin/community-codes', undefined, 'wrong-key');
    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
  });

  it('mints codes (201) with kebab slug default, unambiguous tail and redeemUrl', async () => {
    const res = await admin('post', '/api/v2/admin/community-codes', {
      items: [
        { communityName: 'E2E Test Scholars' },
        {
          communityName: 'E2E Test Guild',
          communitySlug: 'e2e-test-guild',
          maxRedemptions: 2,
          validUntil: new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString(),
          durationMonths: 6,
        },
      ],
    });
    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.created).toHaveLength(2);

    const [a, b] = res.body.created;
    expect(a.communityName).toBe('E2E Test Scholars');
    expect(a.communitySlug).toBe('e2e-test-scholars'); // kebab default
    expect(a.durationMonths).toBe(12);
    expect(a.maxRedemptions).toBeNull();
    expect(a.code).toMatch(/^E2E-TEST-SCHOLARS-[A-Z2-9]{5}$/);
    expect(a.redeemUrl).toBe(`https://app.learnrithm.com/redeem/${a.code}`);

    expect(b.communitySlug).toBe('e2e-test-guild'); // explicit slug honored
    expect(b.maxRedemptions).toBe(2);
    expect(b.durationMonths).toBe(6);
    expect(b.validUntil).toBeTruthy();

    // Tail alphabet: no I, L, O, 0, 1 (the slug prefix may legitimately
    // contain those letters — only the random tail is unambiguous).
    const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
    for (const c of [a.code, b.code]) {
      const tail = c.slice(c.lastIndexOf('-') + 1);
      expect(tail).toHaveLength(5);
      expect(tail.split('').every((ch: string) => ALPHABET.includes(ch))).toBe(true);
    }
  });

  it('400 when an item has no communityName', async () => {
    const res = await admin('post', '/api/v2/admin/community-codes', {
      items: [{ communitySlug: 'no-name' }],
    });
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it('lists codes with redemptionCount', async () => {
    const res = await admin('get', '/api/v2/admin/community-codes');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const listed = res.body.codes as any[];
    expect(listed.length).toBeGreaterThanOrEqual(5);
    const okCode = listed.find((c) => c.code === CODE_OK);
    expect(okCode).toBeTruthy();
    expect(okCode.active).toBe(true);
    expect(okCode.maxRedemptions).toBeNull();
    expect(okCode.redemptionCount).toBeGreaterThanOrEqual(1); // seeded redeem tests ran
    expect(typeof okCode.createdAt).toBe('string');
    for (const c of listed) expect(typeof c.redemptionCount).toBe('number');
  });

  it('PATCH toggles active; 404 for unknown id', async () => {
    const createRes = await admin('post', '/api/v2/admin/community-codes', {
      items: [{ communityName: 'E2E Test Patchers' }],
    });
    const id = (
      await prisma.communityCode.findUnique({ where: { code: createRes.body.created[0].code } })
    )!.id;

    const patch = await admin('patch', `/api/v2/admin/community-codes/${id}`, {
      active: false,
      maxRedemptions: 3,
    });
    expect(patch.status).toBe(200);
    expect(patch.body.success).toBe(true);
    expect(patch.body.code.active).toBe(false);
    expect(patch.body.code.maxRedemptions).toBe(3);

    const unknown = await admin(
      'patch',
      `/api/v2/admin/community-codes/${'a'.repeat(24)}`,
      { active: true },
    );
    expect(unknown.status).toBe(404);

    const malformed = await admin('patch', '/api/v2/admin/community-codes/not-an-id', {
      active: true,
    });
    expect(malformed.status).toBe(404);
  });

  it('searches redemptions by email/name/code fragment, community slug; aggregates communities', async () => {
    // Self-contained fixture: a dedicated user + redemption row, so this test
    // does not depend on grant-test rows existing or their order.
    const searcher = await seedUser();
    const searchCode = `${CODE_PREFIX}-SEARCH-WK3N7`;
    await prisma.communityCode.create({
      data: {
        code: searchCode,
        communityName: 'E2E Test Searchers',
        communitySlug: 'e2e-test-searchers',
        durationMonths: 3,
        active: true,
      },
    });
    await prisma.communityRedemption.create({
      data: {
        userId: searcher.id,
        email: searcher.email,
        code: searchCode,
        communitySlug: 'e2e-test-searchers',
        communityName: 'E2E Test Searchers',
      },
    });

    // Email fragment → the joined User display name comes back. (Full email:
    // every seeded email shares the 'e2etest-community-' prefix, so a short
    // fragment would match all users.)
    const byEmail = await admin(
      'get',
      `/api/v2/admin/community-redemptions?query=${encodeURIComponent(searcher.email)}`,
    );
    expect(byEmail.status).toBe(200);
    expect(byEmail.body.success).toBe(true);
    expect(byEmail.body.total).toBe(1);
    const hit = byEmail.body.redemptions[0];
    expect(hit.email).toBe(searcher.email);
    expect(hit.name).toBeTruthy(); // User name joined
    expect(hit.userId).toBe(searcher.id);
    expect(hit.communitySlug).toBe('e2e-test-searchers');
    expect(hit.redeemedAt).toBeTruthy();

    // Code fragment → same single row.
    const byCode = await admin('get', '/api/v2/admin/community-redemptions?query=SEARCH');
    expect(byCode.body.total).toBe(1);
    expect(byCode.body.redemptions[0].code).toBe(searchCode);

    // User display-name fragment → matched via the userId IN join.
    const byName = await admin(
      'get',
      `/api/v2/admin/community-redemptions?query=${encodeURIComponent(hit.name as string)}`,
    );
    expect(byName.body.total).toBe(1);
    expect(byName.body.redemptions[0].email).toBe(searcher.email);

    // communityName fragment → matched on the redemption row itself.
    const byCommunityName = await admin(
      'get',
      '/api/v2/admin/community-redemptions?query=E2E+Test+Searchers',
    );
    expect(byCommunityName.body.total).toBe(1);

    // community=<slug> filter + the communities aggregation (over ALL rows).
    const byCommunity = await admin(
      'get',
      '/api/v2/admin/community-redemptions?community=e2e-test-searchers',
    );
    expect(byCommunity.body.total).toBe(1);
    const communities = byCommunity.body.communities as any[];
    const mine = communities.find((c) => c.slug === 'e2e-test-searchers');
    expect(mine).toBeTruthy();
    expect(mine.count).toBe(1);
    expect(communities.length).toBeGreaterThanOrEqual(2); // academy rows exist too

    // limit clamps the page but total stays whole.
    const limited = await admin(
      'get',
      `/api/v2/admin/community-redemptions?community=${COMMUNITY_SLUG}&limit=1`,
    );
    expect(limited.body.redemptions).toHaveLength(1);
    expect(limited.body.total).toBeGreaterThanOrEqual(1);
  });

  it('returns an empty (but well-shaped) result for a non-matching query', async () => {
    const res = await admin(
      'get',
      `/api/v2/admin/community-redemptions?query=${encodeURIComponent('zzz-no-such-thing')}`,
    );
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.total).toBe(0);
    expect(res.body.redemptions).toEqual([]);
  });
});

// ─── Cleanup ─────────────────────────────────────────────────────────────────

afterAll(async () => {
  await prisma.communityRedemption.deleteMany({
    where: { OR: [{ code: { startsWith: CODE_PREFIX } }, { communitySlug: { startsWith: 'e2e-test' } }] },
  });
  await prisma.communityCode.deleteMany({
    where: { OR: [{ code: { startsWith: CODE_PREFIX } }, { communitySlug: { startsWith: 'e2e-test' } }] },
  });
  await prisma.user.deleteMany({ where: { email: { startsWith: EMAIL_PREFIX } } });

  const [codes, redemptions, users] = await Promise.all([
    prisma.communityCode.count({ where: { code: { startsWith: CODE_PREFIX } } }),
    prisma.communityRedemption.count({ where: { code: { startsWith: CODE_PREFIX } } }),
    prisma.user.count({ where: { email: { startsWith: EMAIL_PREFIX } } }),
  ]);
  expect(codes).toBe(0);
  expect(redemptions).toBe(0);
  expect(users).toBe(0);

  await mongod.stop();
}, 60_000);
