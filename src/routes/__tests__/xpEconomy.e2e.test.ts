/**
 * XP economy — END-TO-END against a real MongoDB replica set.
 *
 * REAL Express routes + middleware (session auth), REAL Prisma client, the
 * real award / shop / Pro pass / league / push code over a real mongod
 * (mongodb-memory-server, same boot as study.e2e). Fakes: the AI writer (study
 * plans), and the outbound senders only — Expo push delivery, APNs Live
 * Activities, device lookup (every user "has a phone"), Telegram + OneSignal.
 * Time is moved by passing a fake `now` to the service entry points the tick
 * and the awards take; HTTP calls run on the real clock.
 *
 * Run: E2E_MONGO_VERSION=8.2.6 npx vitest run src/routes/__tests__/xpEconomy.e2e.test.ts
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import express from 'express';
import type { Express } from 'express';
import { fakeAi } from '../../services/study/__tests__/fakeAi';

const h = vi.hoisted(() => ({
  ai: { generateQuiz: vi.fn(), chatCompletion: vi.fn() },
  sendToDevices: vi.fn(async (tokens: string[], _t: string, _b: string, _d: unknown) => ({
    results: tokens.map(() => ({ success: true, providerTicketId: 'ticket' })),
  })),
  sendLiveActivityPush: vi.fn(async () => ({ ok: true })),
}));
vi.mock('@/services/openai/openaiService', () => ({ default: h.ai, openaiService: h.ai }));
vi.mock('@/services/expoNotificationService', async (orig) => {
  const real = (await orig()) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(real)) out[k] = typeof v === 'function' ? vi.fn(async () => ({ results: [] })) : v;
  out.sendToDevices = h.sendToDevices;
  return out;
});
vi.mock('@/services/deviceService', async (orig) => ({
  ...((await orig()) as object),
  getActiveDevices: vi.fn(async (userId: string) => [{ id: `dev-${userId}`, pushToken: `ExponentPushToken[${userId}]` }]),
}));
vi.mock('@/services/notifications/apnsLiveActivity', async (orig) => ({ ...((await orig()) as object), sendLiveActivityPush: h.sendLiveActivityPush }));
vi.mock('@/services/telegramPurchaseNotifier', () => ({ notifyTelegramPurchase: vi.fn(async () => undefined) }));
vi.mock('@/services/oneSignalService', async (orig) => {
  const real = (await orig()) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(real)) out[k] = typeof v === 'function' ? vi.fn(async () => undefined) : v;
  return out;
});

/* eslint-disable @typescript-eslint/no-explicit-any */
let prisma: any;
let ENV: any;
let mongod: MongoMemoryReplSet;
let app: Express;
let M: Record<string, any> = {};
const load = (s: string) => import(/* @vite-ignore */ s);

const MS_H = 3_600_000;
const MS_D = 86_400_000;
const RC_SECRET = 'rc-e2e-secret';

beforeAll(async () => {
  mongod = await MongoMemoryReplSet.create({
    binary: { version: process.env.E2E_MONGO_VERSION || '5.0.28' },
    replSet: { count: 1, storageEngine: 'wiredTiger' },
    instanceOpts: [{ launchTimeout: 60000 }],
  });
  process.env.DATABASE_URL = mongod.getUri('learnrithm-xp-e2e');
  process.env.REVENUECAT_WEBHOOK_AUTH_HEADER = RC_SECRET;

  const [prismaMod, routerMod, envMod, rcMod, paystackMod, errMod] = await Promise.all([
    load('../../config/db/prisma'),
    load('../../routes/api/v2'),
    load('../../validations/envSchema'),
    load('../../routes/webhooks/revenuecat'),
    load('../../controllers/paystack-webhook-controller'),
    load('../../middleware/errorHandler'),
  ]);
  prisma = prismaMod.default;
  ENV = envMod.ENV;
  M = {
    award: await load('../../services/xp/awardXp'),
    shop: await load('../../services/xp/shop'),
    pass: await load('../../services/xp/proPass'),
    leagues: await load('../../services/xp/leagues'),
    pushes: await load('../../services/xp/xpPushes'),
    math: await load('../../services/xp/xpMath'),
    store: await load('../../services/xp/xpStore'),
    pay: await load('../../utils/paymentUtils'),
    usage: await load('../../utils/usageUtils'),
    leveling: await load('../../utils/xpLeveling'),
    comeback: await load('../../services/notifications/comebackRules'),
    consts: await load('../../notifications/constants'),
    streak: await load('../../utils/streakEngine'),
    guard: await load('../../services/xp/quizSaveGuard'),
    excl: await load('../../services/xp/leaderboardExclusion'),
  };
  app = express();
  app.set('trust proxy', true);
  app.use(express.json({ limit: '10mb' }));
  app.use('/api/v2', routerMod.default);
  app.use('/api/webhooks/revenuecat', rcMod.default);
  app.post('/api/webhooks/paystack', paystackMod.paystackWebhookHandler);
  app.use(errMod.errorHandler);

  // `prisma db push` never runs here: create the unique indexes the code relies on.
  const uniq = (collection: string, key: Record<string, number>, name: string) =>
    prisma.$runCommandRaw({ createIndexes: collection, indexes: [{ key, name, unique: true }] });
  await uniq('UserProgress', { userId: 1 }, 'UserProgress_userId_key');
  await uniq('UserDailyTask', { userId: 1, date: 1, taskType: 1 }, 'UserDailyTask_userId_date_taskType_key');
  await uniq('WebhookEvent', { eventId: 1 }, 'WebhookEvent_eventId_key');
  // Create the collections up front (and let the raw store make its indexes)
  // so no test's transaction is the one that creates a collection: on a cold
  // database that races catalog changes and aborts with a write conflict.
  for (const c of ['QuizResult', 'QuizAnalysis', 'QuizReward', 'XpEvent', 'UserProgress', 'UserPowerUp', 'NotificationLog', 'UserActivityEvent', 'UserDailyTask']) {
    await prisma.$runCommandRaw({ create: c }).catch(() => undefined);
  }
  await M.store.xpFind('xp_daily', {});
  h.ai.chatCompletion.mockImplementation(fakeAi({ syllabus: ['A', 'B', 'C', 'D', 'E', 'F'] }).chat as never);
}, 240_000);

afterAll(async () => {
  await prisma?.$disconnect();
  await mongod?.stop();
});

// ─── helpers ─────────────────────────────────────────────────────────────────

const unique = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
interface TestUser { id: string; email: string; token: string; name: string }

async function seedUser(opts: { name?: string; tz?: string; user?: Record<string, unknown>; email?: string } = {}): Promise<TestUser> {
  const email = opts.email ?? `e2etest-xp-${unique()}@test.com`;
  const name = opts.name ?? 'Xp Tester';
  const user = await prisma.user.create({
    data: {
      email, name, method: 'email', plan: 'free', isPro: false, isVerified: true, timezone: opts.tz ?? 'UTC',
      archived: false, createdAt: new Date(), lastLogin: new Date(), revenuecatEntitlements: [], notificationsEnabled: true,
      ...(opts.user ?? {}),
    },
  });
  const token = jwt.sign({ user: { id: user.id, email, name } }, ENV.JWT_SECRET, { expiresIn: '1h' });
  return { id: user.id, email, token, name };
}

async function seedProgress(u: TestUser, p: { coins?: number; xp?: number; streak?: number; freezes?: number; lastActive?: Date } = {}) {
  const { levelFromXp } = M.leveling;
  const info = levelFromXp(p.xp ?? 0);
  await prisma.userProgress.create({
    data: {
      userId: u.id, userEmail: u.email, currentXp: BigInt(p.xp ?? 0), currentLevel: BigInt(info.level), nextLevelThreshold: BigInt(info.nextLevelThreshold ?? 100),
      coins: BigInt(p.coins ?? 0), currentStreak: BigInt(p.streak ?? 0), maxStreak: BigInt(p.streak ?? 0), overallAccuracy: 0,
      totalQuizzesTaken: BigInt(0), totalQuestionsAnswered: BigInt(0), totalCorrectAnswers: BigInt(0), totalStudyTime: BigInt(0),
      badges: [], lastActive: p.lastActive ?? new Date(), topicProgress: {}, streakFreezeCount: p.freezes ?? 0,
    },
  });
}

const auth = (u: TestUser) => ['Authorization', `Bearer ${u.token}`] as [string, string];
const progress = async (u: TestUser) => prisma.userProgress.findUnique({ where: { userId: u.id } });
const coins = async (u: TestUser) => Number((await progress(u))?.coins ?? 0);
const events = (u: TestUser, where: Record<string, unknown> = {}) => prisma.xpEvent.findMany({ where: { userId: u.id, ...where }, orderBy: { createdAt: 'asc' } });
const userRow = (u: TestUser) => prisma.user.findUnique({ where: { id: u.id } });
/** Let the quiz save's background work (daily-task ticks) land. */
const settle = () => new Promise((r) => setTimeout(r, 400));
const sum = (rows: Array<{ amount: unknown }>) => rows.reduce((s, r) => s + Number(r.amount), 0);

function quizQuestions(correct: boolean[]) {
  return correct.map((ok, i) => ({ id: `q${i}`, question: `Q${i}?`, correctAnswer: 'A', userAnswer: ok ? 'A' : 'B', selectedAnswer: ok ? 'A' : 'B', isCorrect: ok }));
}
async function saveQuiz(u: TestUser, correct: boolean[] = [true, true, true, true, false]) {
  return request(app)
    .post('/api/v2/quiz/save-result')
    .set(...auth(u))
    .send({ topic: `Topic ${unique()}`, score: correct.filter(Boolean).length, totalQuestions: correct.length, timeSpent: 120, questions: quizQuestions(correct) });
}
const buy = (u: TestUser, itemId: string, idempotencyKey?: string) =>
  request(app).post('/api/v2/shop/purchase').set(...auth(u)).send({ itemId, ...(idempotencyKey ? { idempotencyKey } : {}) });

async function quizXpRow(u: TestUser, resultId: string) {
  return prisma.xpEvent.findFirst({ where: { userId: u.id, source: 'quiz', sourceId: resultId } });
}

/** Push log rows that actually went out, per reason. */
async function sentReasons(u: TestUser): Promise<string[]> {
  const rows = await prisma.notificationLog.findMany({ where: { userId: u.id, status: 'sent' }, orderBy: { createdAt: 'asc' } });
  return rows.map((r: any) => r.reason);
}

// ─── 1. awards ───────────────────────────────────────────────────────────────

describe('1. awards over the real routes', () => {
  it('quiz save-result pays XP + coins through awardXp; first award of the day is 2×, the next is not; XP and coin rows are separate', async () => {
    const u = await seedUser();
    const first = await saveQuiz(u);
    expect(first.status).toBe(200);
    expect(first.body.xpEarned).toBeGreaterThan(0);
    expect(first.body.coinsGained).toBeGreaterThan(0);

    const id1 = first.body.quizResult.id;
    const xpRow = await quizXpRow(u, id1);
    expect(Number(xpRow.amount)).toBe(first.body.xpEarned);
    expect(xpRow.metadata.unit).toBe('xp');
    expect(xpRow.metadata.breakdown.firstSessionMultiplier).toBe(2);
    const coinRow = await prisma.xpEvent.findFirst({ where: { userId: u.id, source: 'coin_earn', sourceId: `quiz:${id1}` } });
    expect(coinRow.metadata.unit).toBe('coins');
    expect(Number(coinRow.amount)).toBe(first.body.coinsGained);

    const second = await saveQuiz(u);
    expect(second.status).toBe(200);
    const xpRow2 = await quizXpRow(u, second.body.quizResult.id);
    expect(xpRow2.metadata.breakdown.firstSessionMultiplier).toBe(1);

    await settle();
    // Progress = everything the ledger paid (the saves also tick daily tasks: flat XP rows of their own).
    const all = await events(u);
    const p = await progress(u);
    expect(Number(p.currentXp)).toBe(sum(all.filter((e: any) => e.metadata?.unit === 'xp')));
    expect(Number(p.coins)).toBe(sum(all.filter((e: any) => e.source === 'coin_earn')));
    expect(all.filter((e: any) => e.source === 'daily').length).toBeGreaterThan(0);
    const daily = await M.award.getDailyState(u.id, 'UTC');
    expect(daily.firstSessionAtMs).toBeTruthy();
    expect(daily.xp).toBe(Number(p.currentXp));
  });

  it('idempotent replay: the same save again is refused (409) and the same award key pays nothing twice', async () => {
    const u = await seedUser();
    const body = { topic: `Replay ${unique()}`, score: 3, totalQuestions: 3, timeSpent: 60, questions: quizQuestions([true, true, true]) };
    const a = await request(app).post('/api/v2/quiz/save-result').set(...auth(u)).send(body);
    const b = await request(app).post('/api/v2/quiz/save-result').set(...auth(u)).send(body);
    expect(a.status).toBe(200);
    expect(b.status).toBe(409);
    await settle();
    const before = await events(u);
    const coinsBefore = await coins(u);
    // A retried award with the quiz's key (what a retried transaction would do).
    const replay = await M.award.awardXp({ userId: u.id, source: 'quiz', sourceId: a.body.quizResult.id, baseXp: 50 });
    expect(replay.skipped).toBe(true);
    expect(replay.xp).toBe(0);
    expect((await events(u)).length).toBe(before.length);
    expect(await events(u, { source: 'quiz' })).toHaveLength(1);
    expect(await coins(u)).toBe(coinsBefore);
  });

  it('a study-session complete pays through awardXp once (first-session 2×); completing again pays nothing', async () => {
    const u = await seedUser();
    const plan = await request(app).post('/api/v2/study/sessions/plan').set(...auth(u)).send({ minutes: 10, goal: { type: 'topic', topic: 'Cells' } });
    expect(plan.status).toBe(200);
    const sid = plan.body.sessionId;
    const ms = Date.now() - 10 * 60_000;
    await prisma.$runCommandRaw({ update: 'study_sessions', updates: [{ q: { _id: sid }, u: { $set: { startedAtMs: ms, createdAtMs: ms } } }] });
    const doc: any = ((await prisma.$runCommandRaw({ find: 'study_sessions', filter: { _id: sid }, limit: 1 })) as any).cursor.firstBatch[0];
    const answers = doc.prove.map((q: any) => q.correctIndex);
    const body = { learnDone: true, practiseScore: 1, proveAnswers: answers, minutesFocused: 0 };
    const done = await request(app).post(`/api/v2/study/sessions/${sid}/complete`).set(...auth(u)).send(body);
    expect(done.status).toBe(200);
    const rows = await events(u, { source: 'study_session' });
    expect(rows).toHaveLength(1);
    expect(rows[0].metadata.breakdown.firstSessionMultiplier).toBe(2);
    const coinRows = await events(u, { source: 'coin_earn', sourceId: `study_session:${sid}` });
    expect(coinRows).toHaveLength(1);
    const xpBefore = Number((await progress(u)).currentXp);
    // (the session also ticks daily tasks, which pay their own flat XP rows)
    const xpRows = (await events(u)).filter((e: any) => e.metadata?.unit === 'xp');
    expect(xpBefore).toBe(sum(xpRows));

    const again = await request(app).post(`/api/v2/study/sessions/${sid}/complete`).set(...auth(u)).send(body);
    expect(again.status).toBe(200);
    expect(await events(u, { source: 'study_session' })).toHaveLength(1);
    expect(Number((await progress(u)).currentXp)).toBe(xpBefore);
  });

  it('the daily soft cap reduces later awards', async () => {
    const u = await seedUser();
    await seedProgress(u);
    const today = M.streak.localDayString(new Date(), 'UTC');
    // 1300 multiplied XP already earned today, first session already used.
    await M.store.xpUpdate('xp_daily', { _id: `${u.id}:${today}` }, { $set: { userId: u.id, date: today, rawXp: 1300, xp: 1000, awards: 5, firstSessionAtMs: Date.now() - MS_H } }, true);
    const res = await saveQuiz(u, [true, true, true, true, true]);
    expect(res.status).toBe(200);
    const b = (await quizXpRow(u, res.body.quizResult.id)).metadata.breakdown;
    expect(b.firstSessionMultiplier).toBe(1);
    expect(b.softCapReduction).toBeGreaterThan(0);
    // Beyond 1200 everything pays the 20% tail rate.
    expect(b.total - b.lucky).toBe(Math.round(b.beforeCap * 0.2));
  });

  it('weekly leaderboard and comeback sums count XP rows only, never coin rows', async () => {
    const u = await seedUser();
    const r = await saveQuiz(u);
    expect(r.status).toBe(200);
    expect((await request(app).post('/api/v2/user/spend-coins').set(...auth(u)).send({ amount: 1, reason: 'test' })).status).toBe(200);
    await settle();
    const all = await events(u);
    const xpOnly = sum(all.filter((e: any) => !['coin_earn', 'coin_spend', 'spend'].includes(e.source) && Number(e.amount) > 0));
    const coinEarn = sum(all.filter((e: any) => e.source === 'coin_earn'));
    expect(coinEarn).toBeGreaterThan(0);

    const lb = await request(app).get('/api/v2/leaderboard?scope=weekly&limit=100').set(...auth(u));
    expect(lb.status).toBe(200);
    const me = lb.body.data.entries.find((e: any) => e.userId === u.id);
    expect(me.xp).toBe(xpOnly);

    // weeklyRecapRule (Sunday evening recap): the XP line is XP only.
    const ctx: any = { userId: u.id, timezone: 'UTC', localDate: '2026-12-20', localHour: 19, now: new Date(), currentStreak: 0, longestStreak: 0, prefs: {} };
    const recap = await M.comeback.weeklyRecapRule(ctx);
    expect(recap.body).toContain(`${xpOnly} XP`);

    // leaderboardRule: P has 50 XP but a million coins; Q has 100 XP. If coin
    // rows were summed nobody would be ahead of P and there'd be no candidate.
    const P = await seedUser();
    const Q = await seedUser();
    await prisma.xpEvent.createMany({
      data: [
        { userId: P.id, source: 'quiz', sourceId: `p-${unique()}`, amount: BigInt(50), balanceAfter: BigInt(50), metadata: { unit: 'xp' }, createdAt: new Date() },
        { userId: P.id, source: 'coin_earn', sourceId: `p-${unique()}`, amount: BigInt(1_000_000), balanceAfter: BigInt(1_000_000), metadata: { unit: 'coins' }, createdAt: new Date() },
        { userId: Q.id, source: 'quiz', sourceId: `q-${unique()}`, amount: BigInt(100), balanceAfter: BigInt(100), metadata: { unit: 'xp' }, createdAt: new Date() },
      ],
    });
    const cand = await M.comeback.leaderboardRule({ ...ctx, userId: P.id });
    expect(cand?.reason).toBe(M.consts.NotificationReason.COMEBACK_LEADERBOARD_PASSED);
  });
});

// ─── 2. concurrency ──────────────────────────────────────────────────────────

describe('2. concurrency on the atomic claims', () => {
  it('10 simultaneous purchases with the SAME idempotency key debit exactly once', async () => {
    const u = await seedUser();
    await seedProgress(u, { coins: 1000 });
    const key = `same-key-${unique()}`;
    const res = await Promise.all(Array.from({ length: 10 }, () => buy(u, 'streak_freeze', key)));
    const statuses = res.map((r) => r.status);
    expect(statuses.filter((s) => s === 201)).toHaveLength(1);
    for (const r of res) if (r.status !== 201) expect([200, 409]).toContain(r.status);
    for (const r of res.filter((x) => x.status === 409)) expect(r.body.code).toBe('PURCHASE_IN_PROGRESS');
    expect(await coins(u)).toBe(900);
    expect(Number((await progress(u)).streakFreezeCount)).toBe(1);
    expect(await events(u, { source: 'coin_spend' })).toHaveLength(1);
    // A later replay returns the stored result.
    const replay = await buy(u, 'streak_freeze', key);
    expect(replay.status).toBe(200);
    expect(replay.body.data.replayed).toBe(true);
  });

  it('10 simultaneous different-key purchases with coins for 3: exactly 3 succeed, balance never negative, effects add up', async () => {
    const u = await seedUser();
    await seedProgress(u, { coins: 450 });
    const t0 = Date.now();
    const res = await Promise.all(Array.from({ length: 10 }, (_, i) => buy(u, 'double_xp_30', `diff-key-${i}-${unique()}`)));
    const ok = res.filter((r) => r.status === 201);
    expect(ok).toHaveLength(3);
    for (const r of res.filter((x) => x.status !== 201)) expect(['INSUFFICIENT_COINS', 'WEEKLY_LIMIT']).toContain(r.body.code);
    expect(await coins(u)).toBe(0);
    expect(sum(await events(u, { source: 'coin_spend' }))).toBe(-450);
    // Weekly counter: only the 3 that went through hold a slot.
    const wk = M.math.leagueWeekKey(new Date());
    const lim = await M.store.xpFindOne('xp_shop_limits', { _id: `${u.id}:double_xp_30:${wk}` });
    expect(lim.count).toBe(3);
    // Three purchases = 90 minutes of double XP, in one running window.
    const rows = await prisma.userPowerUp.findMany({ where: { userId: u.id, powerUpId: 'double-xp-30', expiresAt: { gt: new Date() } } });
    const until = Math.max(...rows.map((r: any) => r.expiresAt.getTime()));
    expect(until - t0).toBeGreaterThanOrEqual(90 * 60_000 - 5_000);
    expect(until - t0).toBeLessThanOrEqual(90 * 60_000 + 30_000);
  });

  it('two (and ten) simultaneous identical award calls pay once', async () => {
    const u = await seedUser();
    await seedProgress(u);
    const two = await Promise.all([0, 1].map(() => M.award.awardXp({ userId: u.id, source: 'course_complete', sourceId: 'course-race-1' })));
    expect(two.filter((r: any) => r.awarded)).toHaveLength(1);
    expect(await events(u, { source: 'course_complete' })).toHaveLength(1);
    expect(Number((await progress(u)).currentXp)).toBe(150);

    const ten = await Promise.all(Array.from({ length: 10 }, () => M.award.awardXp({ userId: u.id, source: 'certificate', sourceId: 'certificate-race-1' })));
    expect(ten.filter((r: any) => r.awarded)).toHaveLength(1);
    expect(await events(u, { source: 'certificate' })).toHaveLength(1);
    expect(await events(u, { source: 'coin_earn', sourceId: 'certificate:certificate-race-1' })).toHaveLength(1);
    expect(Number((await progress(u)).currentXp)).toBe(250);

    // Study sessions use the same key space: two racing awards for one session id pay once.
    const s = await Promise.all([0, 1].map(() => M.award.awardStudySessionXp({ userId: u.id, sessionId: 'sess-race-1', baseXp: 40 })));
    expect(s.filter((r: any) => r.awarded)).toHaveLength(1);
    expect(await events(u, { source: 'study_session' })).toHaveLength(1);
  });

  it('transactional awards racing each other: every save succeeds, and league / day counters match the XP actually paid', async () => {
    const u = await seedUser();
    await seedProgress(u);
    const daily = await load('../../controllers/daily-task-controller');
    const tasks = ['daily_login', 'complete_quiz', 'get_80_percent', 'maintain_streak'];
    for (let round = 0; round < 4; round++) {
      const res = await Promise.all([
        saveQuiz(u),
        saveQuiz(u),
        daily.applyDailyTask(u.id, tasks[round]),
        M.award.awardXp({ userId: u.id, source: 'certificate', sourceId: `certificate-tx-race-${round}` }),
      ]);
      expect(res[0].status).toBe(200);
      expect(res[1].status).toBe(200);
    }
    await new Promise((r) => setTimeout(r, 500)); // the saves' own background daily-task ticks
    const paid = sum((await events(u)).filter((e: any) => e.metadata?.unit === 'xp'));
    expect(Number((await progress(u)).currentXp)).toBe(paid);
    const member = await M.store.xpFindOne('xp_league_members', { _id: `${M.math.leagueWeekKey(new Date())}:${u.id}` });
    expect(member.weekXp).toBe(paid);
    const day = await M.award.getDailyState(u.id, 'UTC');
    expect(day.xp).toBe(paid);
  });

  it('a failed / empty award does not burn its key', async () => {
    const u = await seedUser();
    await seedProgress(u);
    const zero = await M.award.awardXp({ userId: u.id, source: 'daily_task', sourceId: 'zero-1', baseXp: 0 });
    expect(zero.awarded).toBe(false);
    const later = await M.award.awardXp({ userId: u.id, source: 'daily_task', sourceId: 'zero-1', baseXp: 10 });
    expect(later.awarded).toBe(true);
    expect(later.xp).toBe(10);
  });
});

// ─── 3. shop effects ─────────────────────────────────────────────────────────

describe('3. shop effects', () => {
  it('streak freeze: increments, respects the cap (coins refunded) and the weekly limit', async () => {
    const u = await seedUser();
    await seedProgress(u, { coins: 1000 });
    expect((await buy(u, 'streak_freeze')).status).toBe(201);
    expect((await buy(u, 'streak_freeze')).status).toBe(201);
    expect(Number((await progress(u)).streakFreezeCount)).toBe(2);
    expect(await coins(u)).toBe(800);
    // Both freezes used up, a third purchase this week hits the weekly limit.
    await prisma.userProgress.update({ where: { userId: u.id }, data: { streakFreezeCount: 0 } });
    const third = await buy(u, 'streak_freeze');
    expect(third.status).toBe(409);
    expect(third.body.code).toBe('WEEKLY_LIMIT');
    expect(await coins(u)).toBe(800);

    const capped = await seedUser();
    await seedProgress(capped, { coins: 500, freezes: 2 });
    const r = await buy(capped, 'streak_freeze');
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('FREEZE_CAP');
    expect(await coins(capped)).toBe(500);
    expect(Number((await progress(capped)).streakFreezeCount)).toBe(2);
    // The refused purchase gave its weekly slot back.
    const lim = await M.store.xpFindOne('xp_shop_limits', { _id: `${capped.id}:streak_freeze:${M.math.leagueWeekKey(new Date())}` });
    expect(lim.count).toBe(0);
  });

  it('double_xp_30 doubles the next award and stops once it expires', async () => {
    const u = await seedUser();
    await seedProgress(u, { coins: 1000 });
    const warm = await saveQuiz(u); // uses up the first-session 2×
    expect((await quizXpRow(u, warm.body.quizResult.id)).metadata.breakdown.firstSessionMultiplier).toBe(2);
    const p = await buy(u, 'double_xp_30');
    expect(p.status).toBe(201);
    expect(p.body.data.effect.doubleXp.multiplier).toBe(2);

    const doubled = await saveQuiz(u);
    const b1 = (await quizXpRow(u, doubled.body.quizResult.id)).metadata.breakdown;
    expect(b1.doubleXpMultiplier).toBe(2);
    expect(b1.firstSessionMultiplier).toBe(1);

    await prisma.userPowerUp.updateMany({ where: { userId: u.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const after = await saveQuiz(u);
    expect((await quizXpRow(u, after.body.quizResult.id)).metadata.breakdown.doubleXpMultiplier).toBe(1);
  });

  it('extra_course raises the enforced course limit; extra_quiz_questions raises the quiz-question limit', async () => {
    const u = await seedUser({ user: { coursesGeneratedCount: 5, quizQuestionsGeneratedCount: 100 } });
    await seedProgress(u, { coins: 1000 });
    expect((await M.usage.canGenerateCourse(u.id)).canGenerate).toBe(false);
    expect((await M.usage.canGenerateQuizQuestions(u.id, 10)).canGenerate).toBe(false);

    expect((await buy(u, 'extra_course')).status).toBe(201);
    expect((await M.usage.canGenerateCourse(u.id)).canGenerate).toBe(true);
    await M.usage.incrementCourseCount(u.id);
    expect((await M.usage.canGenerateCourse(u.id)).canGenerate).toBe(false);

    expect((await buy(u, 'extra_quiz_questions')).status).toBe(201);
    const q = await M.usage.canGenerateQuizQuestions(u.id, 25);
    expect(q.canGenerate).toBe(true);
    expect(q.allowedQuestionCount).toBe(25);

    const usage = await request(app).get('/api/v2/user/usage').set(...auth(u));
    expect(usage.status).toBe(200);
    expect(usage.body.maxCourses).toBe(6);
    expect(usage.body.maxQuizQuestions).toBe(125);

    // Pro users cannot buy free-tier allowance.
    const pro = await seedUser({ user: { isPro: true, plan: 'pro', subscriptionPlan: 'rc_monthly', subscriptionStatus: 'active', subscriptionExpiresAt: new Date(Date.now() + 20 * MS_D) } });
    await seedProgress(pro, { coins: 1000 });
    const r = await buy(pro, 'extra_course');
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('ALREADY_PRO');
    expect(await coins(pro)).toBe(1000);
  });

  it('legacy endpoints still work: /user/streak-freeze/purchase, /user/spend-coins, /user/power-ups', async () => {
    const u = await seedUser();
    await seedProgress(u, { coins: 500 });
    const f = await request(app).post('/api/v2/user/streak-freeze/purchase').set(...auth(u)).send({});
    expect(f.status).toBe(200);
    expect(Number((await progress(u)).streakFreezeCount)).toBe(1);
    expect(await coins(u)).toBe(400);

    const s = await request(app).post('/api/v2/user/spend-coins').set(...auth(u)).send({ amount: 50, reason: 'cosmetic' });
    expect(s.status).toBe(200);
    expect(s.body.data.remainingCoins).toBe(350);
    const tooMuch = await request(app).post('/api/v2/user/spend-coins').set(...auth(u)).send({ amount: 10_000 });
    expect(tooMuch.status).toBe(400);
    expect(await coins(u)).toBe(350);

    const pu = await request(app).post('/api/v2/user/power-ups').set(...auth(u)).send({ powerUpId: 'double-xp' });
    expect(pu.status).toBe(200);
    expect(await coins(u)).toBe(200);
    expect(await M.award.activeDoubleXpUntil(u.id)).toBeTruthy();
    const list = await request(app).get('/api/v2/user/power-ups').set(...auth(u));
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).toContain('double-xp');
  });
});

// ─── 5. leagues ──────────────────────────────────────────────────────────────

describe('5. weekly leagues', () => {
  it('users earning XP join one cohort lazily; GET /league standings, zones and gaps are right', async () => {
    const { leagueWeekKey, previousWeekKey } = M.math;
    const prev = previousWeekKey(leagueWeekKey(new Date()));
    const users: TestUser[] = [];
    for (const n of ['Ada', 'Bo', 'Cy', 'Di']) {
      const u = await seedUser({ name: `${n} Test` });
      // Seat them in Platinum (tier 3) so this cohort is theirs alone.
      await M.store.xpUpdate('xp_league_users', { _id: u.id }, { $set: { tier: 3, lastWeekKey: prev, updatedAtMs: Date.now() } }, true);
      users.push(u);
    }
    const before = await request(app).get('/api/v2/league').set(...auth(users[0]));
    expect(before.body.data.joined).toBe(false);

    // Different XP per user: 3, 2, 1, 0 quizzes' worth.
    for (let i = 0; i < users.length; i++) for (let k = 0; k < 3 - i; k++) expect((await saveQuiz(users[i])).status).toBe(200);
    await M.award.awardXp({ userId: users[3].id, source: 'daily_task', sourceId: 'league-small', baseXp: 1 });
    await settle();

    const views = await Promise.all(users.map((u) => request(app).get('/api/v2/league').set(...auth(u))));
    const cohortIds = new Set(views.map((v) => v.body.data.cohort?.id));
    expect(cohortIds.size).toBe(1);
    const v0 = views[0].body.data;
    expect(v0.joined).toBe(true);
    expect(v0.tier.index).toBe(3);
    expect(v0.cohort.size).toBe(4);
    expect(v0.cohort.promoteCount).toBe(1);
    expect(v0.cohort.relegateCount).toBe(1);
    const st = v0.cohort.standings;
    expect(st.map((s: any) => s.firstName)).toEqual(['Ada', 'Bo', 'Cy', 'Di']);
    for (let i = 1; i < st.length; i++) expect(st[i - 1].weekXp).toBeGreaterThanOrEqual(st[i].weekXp);
    expect(st.map((s: any) => s.zone)).toEqual(['promotion', 'safe', 'safe', 'relegation']);
    // weekXp equals the XP actually paid this week.
    for (let i = 0; i < users.length; i++) {
      expect(st[i].weekXp).toBe(Number((await progress(users[i])).currentXp));
    }
    const bo = views[1].body.data.me;
    expect(bo.rank).toBe(2);
    expect(bo.gapToNext).toBe(st[0].weekXp - st[1].weekXp + 1);
    expect(bo.gapToPromotion).toBe(st[0].weekXp - st[1].weekXp + 1);
    const di = views[3].body.data.me;
    expect(di.zone).toBe('relegation');
    expect(di.gapToSafety).toBe(st[2].weekXp - st[3].weekXp + 1);
    expect(views[0].body.data.me.leadOverRunnerUp).toBe(st[0].weekXp - st[1].weekXp);
  });

  it('weekly rollover with a fake clock: promotion / relegation / lastWeek correct, idempotent when run twice', async () => {
    const { leagueWeekKey, previousWeekKey, weekKeyToStart } = M.math;
    const current = leagueWeekKey(new Date());
    const prev = previousWeekKey(current);
    const prevprev = previousWeekKey(prev);
    const midPrev = new Date(weekKeyToStart(prev).getTime() + 2 * MS_D + 10 * MS_H);
    const ROLL_NAMES = ['Ava', 'Ben', 'Cal', 'Dee', 'Eli', 'Fay', 'Gus', 'Hal', 'Ivy', 'Jo'];
    const users: TestUser[] = [];
    for (let i = 0; i < 10; i++) {
      const u = await seedUser({ name: `${ROLL_NAMES[i]} Roll` });
      await seedProgress(u);
      await M.store.xpUpdate('xp_league_users', { _id: u.id }, { $set: { tier: 2, lastWeekKey: prevprev, updatedAtMs: Date.now() } }, true);
      // Flat award with a fake clock in last week: XP = 100 - 10i.
      const r = await M.award.awardXp({ userId: u.id, source: 'daily_task', sourceId: `roll-${i}`, baseXp: 100 - 10 * i }, { now: new Date(midPrev.getTime() + i * 60_000) });
      expect(r.xp).toBe(100 - 10 * i);
      users.push(u);
    }
    const tooEarly = await M.leagues.finalizeLeagueWeek(prev, new Date(weekKeyToStart(current).getTime() - 60_000));
    expect(tooEarly.ran).toBe(false);

    const at = new Date(weekKeyToStart(current).getTime() + 5 * 60_000);
    const first = await M.leagues.finalizeLeagueWeek(prev, at);
    expect(first.ran).toBe(true);
    expect(first.members).toBeGreaterThanOrEqual(10);
    const second = await M.leagues.finalizeLeagueWeek(prev, new Date(at.getTime() + 15 * 60_000));
    expect(second.ran).toBe(false);
    // Even closing the cohort again changes nothing.
    const member0 = await M.store.xpFindOne('xp_league_members', { _id: `${prev}:${users[0].id}` });
    await M.leagues.finalizeCohort(member0.cohortId, new Date(at.getTime() + 30 * 60_000));

    const expectTier = (i: number) => (i < 3 ? 3 : i >= 7 ? 1 : 2);
    const expectOutcome = (i: number) => (i < 3 ? 'promoted' : i >= 7 ? 'relegated' : 'stayed');
    for (let i = 0; i < 10; i++) {
      const lu = await M.store.xpFindOne('xp_league_users', { _id: users[i].id });
      expect(lu.tier).toBe(expectTier(i));
      expect(lu.lastResult.outcome).toBe(expectOutcome(i));
      expect(lu.lastResult.rank).toBe(i + 1);
      expect(lu.lastResult.finalizedAtMs).toBe(at.getTime()); // second close did not rewrite it
    }
    // Over HTTP on the real clock: lastWeek + the new tier.
    const v = (await request(app).get('/api/v2/league').set(...auth(users[0]))).body.data;
    expect(v.lastWeek.outcome).toBe('promoted');
    expect(v.lastWeek.winnerName).toBe('Ava');
    expect(v.lastWeek.size).toBe(10);
    expect(v.tier.index).toBe(3);
    const v9 = (await request(app).get('/api/v2/league').set(...auth(users[9]))).body.data;
    expect(v9.lastWeek.outcome).toBe('relegated');
    expect(v9.lastWeek.gapToPromotion).toBe(80 - 10 + 1);
    expect(v9.tier.index).toBe(1);
    // Earning XP this week places them in their new tier.
    await M.award.awardXp({ userId: users[9].id, source: 'daily_task', sourceId: 'roll-after', baseXp: 5 });
    const m = await M.store.xpFindOne('xp_league_members', { _id: `${current}:${users[9].id}` });
    expect(m.tier).toBe(1);
  });
});

// ─── 6. push selection ───────────────────────────────────────────────────────

describe('6. push selection on the tick (sender stubbed)', () => {
  it('league pushes: passed / 3 hours / final hour go to the right people, with quiet hours and the per-day caps', async () => {
    const { leagueWeekKey, previousWeekKey, weekKeyToStart } = M.math;
    const week = previousWeekKey(previousWeekKey(leagueWeekKey(new Date())));
    const sunday = weekKeyToStart(week).getTime() + 6 * MS_D;
    const at = (hh: number, mm = 0) => new Date(sunday + hh * MS_H + mm * 60_000);
    const mk = async (name: string, tz: string) => {
      const u = await seedUser({ name, tz });
      await seedProgress(u, { lastActive: at(9) });
      return u;
    };
    const U1 = await mk('Una One', 'UTC');
    const U2 = await mk('Ugo Two', 'UTC');
    const U3 = await mk('Uki Three', 'Asia/Tokyo');
    const U4 = await mk('Uma Four', 'UTC');
    const rec = (u: TestUser, xp: number, t: Date) => M.leagues.recordLeagueXp(u.id, xp, t);
    await rec(U1, 100, at(10));
    await rec(U2, 90, at(10, 1));
    await rec(U3, 80, at(10, 2));
    await rec(U4, 50, at(10, 3));

    // 11:00 — U4 jumps to 110 and passes U1, U2, U3 (Tokyo 20:00, awake).
    let eff = await rec(U4, 60, at(11));
    expect(eff.passed.map((p: any) => p.userId).sort()).toEqual([U1.id, U2.id, U3.id].sort());
    expect(await M.pushes.notifyPassed(eff, at(11))).toBe(3);
    // 12:00 — U2 to 120 passes U4 and U1: U1 already had today's "passed" push.
    eff = await rec(U2, 30, at(12));
    expect(eff.passed.map((p: any) => p.userId).sort()).toEqual([U1.id, U4.id].sort());
    expect(await M.pushes.notifyPassed(eff, at(12))).toBe(1);

    // 21:30 — 2.5 h left: the 3-hours push. Tokyo is 06:30 → quiet.
    await M.pushes.runXpEconomyTick(at(21, 30));
    // 23:30 — final hour: within 80 XP of 1st, quiet hours ignored, 2 league pushes a day max.
    await M.pushes.runXpEconomyTick(at(23, 30));

    const R = M.consts.NotificationReason;
    expect(await sentReasons(U1)).toEqual([R.LEAGUE_OUT_OF_PROMOTION, R.LEAGUE_3H_LEFT]);
    expect(await sentReasons(U2)).toEqual([R.LEAGUE_PASSED, R.LEAGUE_3H_LEFT]);
    expect(await sentReasons(U3)).toEqual([R.LEAGUE_PASSED, R.LEAGUE_1H_LEFT]);
    // U4 led with 110 (the one promotion place) when U2 passed: "slipped out".
    expect(await sentReasons(U4)).toEqual([R.LEAGUE_OUT_OF_PROMOTION, R.LEAGUE_3H_LEFT]);
    // What actually reached the (stubbed) sender matches the log.
    const sentTo = h.sendToDevices.mock.calls.map((c: any[]) => c[0][0]);
    expect(sentTo.filter((t: string) => t.includes(U3.id))).toHaveLength(2);
  });

  it('coin / level / double-XP nudges and Pro pass pushes: right people, right hours, one nudge a day', async () => {
    const { leagueWeekKey, previousWeekKey, weekKeyToStart } = M.math;
    const week = previousWeekKey(previousWeekKey(leagueWeekKey(new Date())));
    const wed = weekKeyToStart(week).getTime() + 2 * MS_D;
    const at = (d: number, hh: number, mm = 0) => new Date(wed + d * MS_D + hh * MS_H + mm * 60_000);
    // XP 30 short of level 3 (level 3 unlocks challenge links).
    let nearXp = 0;
    while (!(M.leveling.levelFromXp(nearXp).level === 2 && M.leveling.levelFromXp(nearXp).xpToNextLevel === 30)) nearXp++;

    const mk = async (name: string, tz: string, p: Parameters<typeof seedProgress>[1], user: Record<string, unknown> = {}) => {
      const u = await seedUser({ name, tz, user });
      await seedProgress(u, { lastActive: at(0, 8), ...p });
      return u;
    };
    const N1 = await mk('Freeze', 'UTC', { coins: 150, streak: 5, xp: nearXp });
    const N2 = await mk('PassAfford', 'UTC', { coins: 1000 });
    const N3 = await mk('PaidPro', 'UTC', { coins: 1000 }, { isPro: true, plan: 'pro', subscriptionPlan: 'rc_monthly', subscriptionStatus: 'active', subscriptionExpiresAt: new Date(Date.now() + 30 * MS_D) });
    const N4 = await mk('NearLevel', 'UTC', { xp: nearXp });
    const N5 = await mk('Double', 'UTC', { xp: 500 });
    const N6 = await mk('NightLA', 'America/Los_Angeles', { coins: 150, streak: 5 });
    const N7 = await mk('Gone', 'UTC', { coins: 150, streak: 5, lastActive: at(-10, 8) });
    const ids = [N1, N2, N3, N4, N5, N6, N7].map((u) => u.id);

    await M.pushes.runXpEconomyTick(at(0, 10), { userIds: ids });
    await M.pushes.runXpEconomyTick(at(0, 13), { userIds: ids });
    // N6 (Los Angeles) is only asked at 02:00 and 05:00 local: quiet hours.
    const awake = ids.filter((id) => id !== N6.id);
    await M.pushes.runXpEconomyTick(at(0, 19, 30), { userIds: awake });
    await M.pushes.runXpEconomyTick(at(0, 23), { userIds: awake });

    const R = M.consts.NotificationReason;
    expect(await sentReasons(N1)).toEqual([R.COINS_FREEZE_AFFORDABLE]); // near-level at 13:00 blocked by the 1-a-day nudge cap
    expect(await sentReasons(N2)).toEqual([R.COINS_PRO_PASS_AFFORDABLE]);
    expect(await sentReasons(N3)).toEqual([]); // already Pro
    expect(await sentReasons(N4)).toEqual([R.XP_NEAR_LEVEL]);
    expect(await sentReasons(N5)).toEqual([R.XP_DOUBLE_UNUSED]);
    expect(await sentReasons(N6)).toEqual([]); // could afford a freeze, but it was night there
    expect(await sentReasons(N7)).toEqual([]); // inactive > 7 days

    // Pro pass: granted Wed 08:00 (fake clock), ends Thu 08:00.
    const P1 = await mk('Passer', 'UTC', { coins: 0 });
    const g = await M.pass.grantProPass(P1.id, at(0, 8));
    expect(g.ok).toBe(true);
    await M.pushes.runXpEconomyTick(at(1, 6, 30)); // 1.5 h left but 06:30 is quiet
    expect(await sentReasons(P1)).toEqual([]);
    await M.pushes.runXpEconomyTick(at(1, 7)); // 1 h left, awake
    await M.pushes.runXpEconomyTick(at(1, 7, 15)); // no second "ending" push
    expect(await sentReasons(P1)).toEqual([R.PRO_PASS_ENDING]);
    await M.pushes.runXpEconomyTick(at(1, 8, 15)); // over: revoked + "ended"
    expect(await sentReasons(P1)).toEqual([R.PRO_PASS_ENDING, R.PRO_PASS_ENDED]);
    const u = await userRow(P1);
    expect(u.isPro).toBe(false);
    expect(u.plan).toBe('free');
  });
});

// ─── 4. Pro pass (last: its tick runs on a clock a day ahead and would close
//     the league week section 5 sets up) ─────────────────────────────────────────────────────────────

describe('4. Pro pass', () => {
  async function waitWebhook(eventIdPart: string) {
    await vi.waitFor(async () => {
      const row = await prisma.webhookEvent.findFirst({ where: { eventId: { contains: eventIdPart } }, orderBy: { createdAt: 'desc' } });
      expect(row?.processed).toBe(true);
    }, { timeout: 10_000, interval: 100 });
  }

  it('grants Pro for 24h, survives stale downgrades, is revoked by the tick, never touches paid state, and is limited to one per 7 days', async () => {
    const free = await seedUser();
    await seedProgress(free, { coins: 2500 });
    const t0 = Date.now();
    const bought = await buy(free, 'pro_pass_24h');
    expect(bought.status).toBe(201);
    let st = await M.pay.getUnifiedSubscriptionStatus(await userRow(free));
    expect(st.isPro).toBe(true);
    expect(st.plan).toBe('xp_pass_24h');
    expect(Math.abs(st.expiresAt.getTime() - (t0 + 24 * MS_H))).toBeLessThan(60_000);
    expect(await coins(free)).toBe(1500);

    // Second purchase while the pass runs → 409.
    const again = await buy(free, 'pro_pass_24h');
    expect(again.status).toBe(409);
    expect(await coins(free)).toBe(1500);

    // Already-Pro (paid) user → ALREADY_PRO, paid fields untouched, coins untouched.
    const paidExp = new Date(Date.now() + 20 * MS_D);
    const paid = await seedUser({ user: { isPro: true, plan: 'pro', subscriptionPlan: 'rc_monthly', subscriptionStatus: 'active', subscriptionExpiresAt: paidExp, revenuecatEntitlements: ['pro'] } });
    await seedProgress(paid, { coins: 1500 });
    const paidBefore = await userRow(paid);
    const refused = await buy(paid, 'pro_pass_24h');
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('ALREADY_PRO');
    const paidAfter = await userRow(paid);
    for (const k of ['isPro', 'plan', 'subscriptionPlan', 'subscriptionStatus']) expect(paidAfter[k]).toEqual(paidBefore[k]);
    expect(paidAfter.subscriptionExpiresAt.getTime()).toBe(paidExp.getTime());
    expect(await coins(paid)).toBe(1500);

    // Stale RevenueCat EXPIRATION for an old subscription during the pass.
    const evId = `evt-exp-${unique()}`;
    const wh = await request(app)
      .post('/api/webhooks/revenuecat')
      .set('Authorization', RC_SECRET)
      .send({ api_version: '1.0', event: { id: evId, type: 'EXPIRATION', app_user_id: free.id, environment: 'PRODUCTION', product_id: 'rc_monthly_old', entitlement_ids: ['pro'], expiration_at_ms: Date.now() - MS_D, event_timestamp_ms: Date.now() } });
    expect(wh.status).toBe(200);
    await waitWebhook(`rc_EXPIRATION_${free.id}`);
    // Stale Paystack subscription.disable during the pass.
    const ps = await request(app).post('/api/webhooks/paystack').send({ event: 'subscription.disable', data: { id: `ps-${unique()}`, subscription_code: `SUB_${unique()}`, customer: { email: free.email } } });
    expect(ps.status).toBe(200);
    // Stale Polar downgrade (every Polar revoke goes through applyUserEntitlement).
    await M.pay.applyUserEntitlement(free.id, { isPro: false, plan: 'free', status: 'canceled' });
    st = await M.pay.getUnifiedSubscriptionStatus(await userRow(free));
    expect(st.isPro).toBe(true);
    expect(st.plan).toBe('xp_pass_24h');

    // A second user whose pass is replaced by a real purchase during the pass.
    const upgr = await seedUser();
    await seedProgress(upgr, { coins: 1000 });
    expect((await buy(upgr, 'pro_pass_24h')).status).toBe(201);
    const realExp = new Date(Date.now() + 365 * MS_D);
    await M.pay.applyUserEntitlement(upgr.id, { isPro: true, plan: 'pro', status: 'active', productId: 'rc_annual', expiresAt: realExp, purchasedAt: new Date() });

    // Before 24h: the tick revokes nothing.
    await M.pushes.runXpEconomyTick(new Date(Date.now() + 23 * MS_H));
    expect((await userRow(free)).isPro).toBe(true);

    // After expiry: the 15-minute tick revokes the pass, leaves paid state alone.
    await M.pushes.runXpEconomyTick(new Date(t0 + 24 * MS_H + 16 * 60_000));
    const ended = await userRow(free);
    expect(ended.isPro).toBe(false);
    expect(ended.plan).toBe('free');
    // (the real clock is still inside the 24h, so check the columns, not the clock)
    expect(ended.subscriptionPlan).not.toBe('xp_pass_24h');
    const up = await userRow(upgr);
    expect(up.isPro).toBe(true);
    expect(up.subscriptionPlan).toBe('rc_annual');
    expect(up.subscriptionExpiresAt.getTime()).toBe(realExp.getTime());
    const paidEnd = await userRow(paid);
    expect(paidEnd.isPro).toBe(true);
    expect(paidEnd.subscriptionPlan).toBe('rc_monthly');
    const upPass = await M.store.xpFind('xp_pro_passes', { userId: upgr.id });
    expect(upPass[0].endReason).toBe('replaced');
    const freePass = await M.store.xpFind('xp_pro_passes', { userId: free.id });
    expect(freePass[0].endReason).toBe('expired');

    // Not Pro any more, but still inside 7 days of the last pass → 409 WEEKLY_LIMIT, no coins taken.
    const week = await buy(free, 'pro_pass_24h');
    expect(week.status).toBe(409);
    expect(week.body.code).toBe('WEEKLY_LIMIT');
    expect(await coins(free)).toBe(1500);
  });
});


// ─── 7. live quiz submit (B1) and joins (B6b) ───────────────────────────────

const liveQ = (i: number) => ({ question: `Live Q${i}?`, options: ['a', 'b', 'c', 'd'], correctAnswer: 'a', difficulty: 'medium', topic: 'Live', explanation: 'x' });
const createLive = (host: TestUser, n = 3, questions: unknown[] = Array.from({ length: n }, (_, i) => liveQ(i))) =>
  request(app).post('/api/v2/quiz/sessions').set(...auth(host)).send({ title: 'Live', topic: 'Live', subtopics: [], difficulty: 'medium', numberOfQuestions: n, questions, timeLimit: null });
const answers = (marks: boolean[]) => marks.map((ok, i) => ({ id: i, question: `Live Q${i}?`, options: ['a', 'b', 'c', 'd'], correctAnswer: 'a', userAnswer: ok ? 'a' : 'b' }));
const joinLive = (u: TestUser, code: string) => request(app).post(`/api/v2/quiz/session/${code}/start`).set(...auth(u)).send({});
const submitLive = (u: TestUser, code: string, body: unknown) => request(app).post(`/api/v2/quiz/session/${code}/submit`).set(...auth(u)).send(body as object);
const sessionRow = (code: string) => prisma.sharedQuizSession.findUnique({ where: { sessionCode: code } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Swap prisma.$transaction for a test; returns the undo (vi.spyOn's restore breaks the extended client). */
function patchTransaction(make: (real: (...a: any[]) => Promise<any>) => (...a: any[]) => Promise<any>) {
  const orig = prisma.$transaction;
  const real = orig.bind(prisma);
  Object.defineProperty(prisma, '$transaction', { value: make(real), configurable: true, writable: true });
  return {
    mockRestore() {
      Object.defineProperty(prisma, '$transaction', { value: orig, configurable: true, writable: true });
    },
  };
}
/** Make every interactive transaction slow (the production latency), keeping the caller's options. */
const slowTransactions = (ms: number) =>
  patchTransaction((real) => (arg: any, opts: any) =>
    typeof arg === 'function' ? real(async (tx: any) => { await sleep(ms); return arg(tx); }, opts) : real(arg, opts));

describe('7. live quiz submit and joins', () => {
  it('the cause of B1: an award transaction slower than 5s fails with Prisma defaults, and runAwardTransaction now allows it', async () => {
    await expect(prisma.$transaction(async () => { await sleep(5_600); return 1; })).rejects.toThrow();
    const ok = await M.award.runAwardTransaction(async () => { await sleep(5_600); return 7; });
    expect(ok).toBe(7);
    expect(M.award.AWARD_TX_DEFAULTS.timeout).toBeGreaterThanOrEqual(30_000);
  }, 30_000);

  it('submit with a production-slow transaction answers 200, pays the quiz + play bonus and saves the participant', async () => {
    const host = await seedUser();
    const player = await seedUser();
    const code = (await createLive(host)).body.sessionCode;
    expect((await joinLive(player, code)).status).toBe(200);
    const spy = slowTransactions(5_600);
    try {
      const s = await submitLive(player, code, { completedQuestions: answers([true, true, false]), timeSpent: 30 });
      expect(s.status).toBe(200);
      expect(s.body.awardFailed).toBe(false);
      expect(s.body.result).toMatchObject({ score: 2, total: 3 });
      expect(s.body.award.xp).toBeGreaterThan(0);
      expect(s.body.liveAward.xp).toBe(20);
    } finally {
      spy.mockRestore();
    }
    const row = await sessionRow(code);
    expect(row.participants).toHaveLength(1);
    expect(row.participants[0]).toMatchObject({ userId: player.id, score: 2, timeSpent: 30 });
    expect(await events(player, { source: 'quiz', sourceId: `session-${code}` })).toHaveLength(1);
  }, 60_000);

  it('a failing award never fails the submit: the attempt and participant are saved, nothing is paid twice', async () => {
    const host = await seedUser();
    const player = await seedUser({ name: '' as any });
    const code = (await createLive(host)).body.sessionCode;
    const spy = patchTransaction(() => async () => { throw new Error('Transaction already closed: timeout'); });
    let s: any;
    try {
      s = await submitLive(player, code, { completedQuestions: answers([true, true, true]) });
    } finally {
      spy.mockRestore();
    }
    expect(s.status).toBe(200);
    expect(s.body.awardFailed).toBe(true);
    expect(s.body.award).toBeNull();
    const row = await sessionRow(code);
    expect(row.participants).toHaveLength(1);
    // No name on the account and no timeSpent: still a valid participant entry.
    expect(row.participants[0]).toMatchObject({ userId: player.id, name: player.email, timeSpent: 0, score: 3 });
    expect(await prisma.quizResult.count({ where: { userId: player.id } })).toBe(1);
    // The single-attempt guard holds.
    expect((await submitLive(player, code, { completedQuestions: answers([true, true, true]) })).status).toBe(409);
  });

  it('answers are graded against the session: a forged 200-answer body scores at most the session size', async () => {
    const host = await seedUser();
    const player = await seedUser();
    const code = (await createLive(host, 3)).body.sessionCode;
    const forged = Array.from({ length: 200 }, (_, i) => ({ id: i, question: 'x', correctAnswer: 'zzz', userAnswer: 'zzz' }));
    const s = await submitLive(player, code, { completedQuestions: forged });
    expect(s.status).toBe(200);
    // The client's own "correct answer" is ignored; only 3 questions exist.
    expect(s.body.result).toMatchObject({ score: 0, total: 3 });
  });

  it('three players at once: every participant is kept, and closing pays the top 3', async () => {
    const host = await seedUser();
    const players = [await seedUser(), await seedUser(), await seedUser()];
    const code = (await createLive(host)).body.sessionCode;
    const res = await Promise.all(players.map((p, i) => submitLive(p, code, { completedQuestions: answers([true, i < 2, i < 1]), timeSpent: 10 + i })));
    expect(res.map((r) => r.status)).toEqual([200, 200, 200]);
    expect((await sessionRow(code)).participants).toHaveLength(3);
    const close = await request(app).post(`/api/v2/quiz/session/${code}/close`).set(...auth(host)).send({});
    expect(close.status).toBe(200);
    await settle();
    const top = await Promise.all(players.map((p) => events(p, { source: 'live_quiz', sourceId: `top3-${code}` })));
    expect(top.map((t) => Number(t[0]?.amount ?? 0))).toEqual([60, 40, 25]);
  });

  it('joins pay at most liveQuizJoinPerDay a day and go through the soft cap', async () => {
    const player = await seedUser();
    const host = await seedUser();
    const per = M.award ? (await load('../../config/xpEconomy')).XP_ECONOMY.liveQuizJoinPerDay : 5;
    const paid: number[] = [];
    for (let i = 0; i <= per; i++) {
      const code = (await createLive(host)).body.sessionCode;
      const j = await joinLive(player, code);
      expect(j.status).toBe(200);
      paid.push(j.body.award?.xp ?? 0);
    }
    expect(paid.slice(0, per).every((x) => x === 25)).toBe(true);
    expect(paid[per]).toBe(0);
    // Soft-capped flat award: counted into the day's raw total.
    const daily = await M.award.getDailyState(player.id, 'UTC');
    expect(daily.rawXp).toBe(25 * per);
  });
});

// ─── 8. solo save-result checks (B2, B5, B6a, c) ────────────────────────────

describe('8. solo quiz save checks', () => {
  const save = (u: TestUser, body: unknown) => request(app).post('/api/v2/quiz/save-result').set(...auth(u)).send(body as object);

  it('B2: score and total come from the questions; a claimed total that does not match is 400', async () => {
    const u = await seedUser();
    const inflated = await save(u, { topic: 'Bad8', score: 100, totalQuestions: 100, timeSpent: 1, questions: quizQuestions([true]) });
    expect(inflated.status).toBe(400);
    expect(inflated.body.code).toBe('VALIDATION_ERROR');
    const tooMany = await save(u, { topic: 'Big', score: 101, totalQuestions: 101, questions: quizQuestions(Array(101).fill(true)) });
    expect(tooMany.status).toBe(400);
    // Score claimed 2, answers say 0.
    const lied = await save(u, { topic: `Lie ${unique()}`, score: 2, totalQuestions: 2, questions: quizQuestions([false, false]) });
    expect(lied.status).toBe(200);
    expect(lied.body.quizResult).toMatchObject({ score: 0, total: 2, accuracy: 0 });
    expect(await events(u, { source: 'quiz' })).toHaveLength(1);
  });

  it('B5: invalid bodies are 400, not 500', async () => {
    const u = await seedUser();
    const q = quizQuestions([true]);
    for (const body of [
      { topic: 'x', score: -1, totalQuestions: 1, questions: q },
      { topic: 'x', score: 1, questions: q },
      { topic: 'x', score: 1, totalQuestions: 1 },
      { topic: 'x', score: '1', totalQuestions: 1, questions: q },
      { topic: 'x', score: 0, totalQuestions: 0, questions: q },
    ]) {
      const r = await save(u, body);
      expect(r.status).toBe(400);
      expect(r.body.code).toBe('VALIDATION_ERROR');
    }
    // Session create: difficulty / topic per question default to the session's; a missing correct answer is 400.
    const host = await seedUser();
    const ok = await createLive(host, 2, [{ question: 'A?', options: ['a', 'b'], correctAnswer: 'a' }, { question: 'B?', options: ['a', 'b'], correctAnswer: 'b', id: 'client-id' }]);
    expect(ok.status).toBe(201);
    const stored = (await sessionRow(ok.body.sessionCode)).questions;
    expect(stored[0]).toMatchObject({ id: 0, difficulty: 'medium', topic: 'Live', explanation: '' });
    expect(stored[1].id).toBe(1);
    const bad = await createLive(host, 1, [{ question: 'A?', options: ['a', 'b'] }]);
    expect(bad.status).toBe(400);
    expect((await submitLive(host, ok.body.sessionCode, {})).status).toBe(400);
    expect(await events(u)).toHaveLength(0);
  });

  it('B6a: an identical save is a double submit within a minute, pays 0 within the window, and pays again after it', async () => {
    const u = await seedUser();
    const body = { topic: `Same ${unique()}`, score: 2, totalQuestions: 2, timeSpent: 30, questions: quizQuestions([true, true]) };
    const first = await save(u, body);
    expect(first.status).toBe(200);
    expect(first.body.xpEarned).toBeGreaterThan(0);
    expect((await save(u, body)).status).toBe(409);

    // Another instance would see the same claim: it lives in Mongo. Move it back 2 minutes.
    const claimId = `${u.id}:${M.guard.quizContentHash(body.topic, body.questions)}`;
    const back = (ms: number) => M.store.xpUpdate('xp_quiz_save_claims', { _id: claimId }, { $inc: { lastAtMs: -ms, paidAtMs: -ms } });
    await back(120_000);
    const again = await save(u, body);
    expect(again.status).toBe(200);
    expect(again.body.xpEarned).toBe(0);
    expect(again.body.reward).toMatchObject({ skipped: true, reason: 'repeat_content', award: null });

    // Different answers are a different quiz: pays.
    const other = await save(u, { ...body, score: 1, questions: quizQuestions([true, false]) });
    expect(other.body.xpEarned).toBeGreaterThan(0);

    await back(25 * MS_H);
    const later = await save(u, body);
    expect(later.status).toBe(200);
    expect(later.body.xpEarned).toBeGreaterThan(0);
  });

  it('(c) save-result returns the full award breakdown in reward.award, legacy fields kept', async () => {
    const u = await seedUser();
    const r = await saveQuiz(u);
    expect(r.status).toBe(200);
    expect(r.body.xpEarned).toBe(r.body.reward.award.xp);
    expect(r.body.reward.award.breakdown).toMatchObject({ firstSessionMultiplier: 2 });
    expect(r.body.reward.award.breakdown).toHaveProperty('softCapReduction');
    expect(r.body).toHaveProperty('breakdown');
    expect(r.body).toHaveProperty('coinsGained');
  });
});

// ─── 9. quiz-flow and course completion (B3, B4) ────────────────────────────

async function seedOwnCourse(u: TestUser, lessons: string[], createdAt = new Date()) {
  return prisma.course.create({
    data: {
      title: 'Chem', mainTopic: 'Chemistry', subtopic: 'Intro', content: JSON.stringify([{ title: 'Chemistry', subtopics: lessons.map((title) => ({ title })) }]),
      contentType: 'text', difficulty: 'beginner', completed: false, isFinalTopic: false, progress: 0, selectedSubtopics: lessons.join(','),
      userEmail: u.email, userId: u.id, createdAt, updatedAt: createdAt,
    } as any,
  });
}

describe('9. quiz-flow lessons and course completion', () => {
  const complete = (u: TestUser, body: Record<string, unknown>) => request(app).post('/api/v2/quiz-flow/complete').set(...auth(u)).send(body);

  it('B3: accuracy is computed, totals are capped, and only a lesson of the user\'s own course pays (once)', async () => {
    const u = await seedUser();
    const other = await seedUser();
    const course = await seedOwnCourse(u, ['Atoms', 'Bonds']);
    const foreign = await seedOwnCourse(other, ['Atoms']);

    expect((await complete(u, { topic: 'Chemistry', subtopic: 'Atoms', courseId: course.id, quizScore: 100, totalQuestions: 1000, accuracy: 10 })).status).toBe(400);
    expect((await complete(u, { topic: 'Chemistry', subtopic: 'Atoms', courseId: course.id, quizScore: 11, totalQuestions: 10 })).status).toBe(400);

    // Free text (no course) and someone else's course: progress saved, nothing paid.
    const free = await complete(u, { topic: `Anything ${unique()}`, subtopic: 'x', quizScore: 10, totalQuestions: 10, accuracy: 100 });
    expect(free.status).toBe(200);
    expect(free.body.xpEarned).toBe(0);
    expect(free.body.awardWithheld).toEqual({ reason: 'UNVERIFIED_LESSON' });
    expect(free.body.progress.totalQuizzesTaken).toBe(1);
    expect((await complete(u, { topic: 'Chemistry', subtopic: 'Atoms', courseId: foreign.id, quizScore: 10, totalQuestions: 10 })).body.xpEarned).toBe(0);
    expect((await complete(u, { topic: 'Chemistry', subtopic: 'Not a lesson', courseId: course.id, quizScore: 10, totalQuestions: 10 })).body.xpEarned).toBe(0);

    // Forged accuracy=100 with a score of 0: paid as 0%.
    const zero = await complete(u, { topic: 'Chemistry', subtopic: 'Atoms', courseId: course.id, quizScore: 0, totalQuestions: 10, accuracy: 100 });
    expect(zero.status).toBe(200);
    const row = (await events(u, { source: 'quiz' }))[0];
    expect(row.metadata.rubric).toMatchObject({ correct: 0, accuracyTier: 0, perfect: 0 });
    expect(row.sourceId).toBe(`topic-complete:${course.id}:atoms`);
    // The same lesson again (any spelling) pays nothing; the other lesson pays.
    expect((await complete(u, { topic: 'Chem', subtopic: ' ATOMS ', courseId: course.id, quizScore: 10, totalQuestions: 10 })).body.xpEarned).toBe(0);
    expect((await complete(u, { topic: 'Chemistry', subtopic: 'Bonds', courseId: course.id, quizScore: 10, totalQuestions: 10 })).body.xpEarned).toBeGreaterThan(0);
    expect(await events(u, { source: 'quiz' })).toHaveLength(2);
  });

  it('B4: no lessons → 409; all lessons done too soon → completed, XP withheld; old enough → +150 once', async () => {
    const u = await seedUser();
    const empty = await request(app).post('/api/v2/course').set(...auth(u)).send({ title: 'QA Empty', content: 'just text, no lessons', mainTopic: 'QA Empty', subtopic: 'x' });
    expect([200, 201]).toContain(empty.status);
    const emptyId = empty.body.course?.id ?? empty.body.id ?? empty.body.data?.id;
    expect(emptyId).toBeTruthy();
    const e1 = await request(app).post(`/api/v2/course/${emptyId}/complete`).set(...auth(u)).send({});
    expect(e1.status).toBe(409);
    expect(e1.body.code).toBe('LESSONS_INCOMPLETE');

    const lessons = ['L1', 'L2', 'L3'];
    const fresh = await seedOwnCourse(u, lessons);
    for (const l of lessons) {
      expect((await request(app).post(`/api/v2/course/${fresh.id}/subtopic/complete`).set(...auth(u)).send({ subtopic: l })).status).toBe(200);
    }
    const tooSoon = await request(app).post(`/api/v2/course/${fresh.id}/complete`).set(...auth(u)).send({});
    expect(tooSoon.status).toBe(200);
    expect(tooSoon.body.award).toBeNull();
    expect(tooSoon.body.awardWithheld.reason).toBe('TOO_SOON');

    await prisma.course.update({ where: { id: fresh.id }, data: { createdAt: new Date(Date.now() - 10 * 60_000) } });
    const paid = await request(app).post(`/api/v2/course/${fresh.id}/complete`).set(...auth(u)).send({});
    expect(paid.body.award.xp).toBe(150);
    const again = await request(app).post(`/api/v2/course/${fresh.id}/complete`).set(...auth(u)).send({});
    expect(again.body.award).toBeNull();
    expect(await events(u, { source: 'course_complete' })).toHaveLength(1);
  });
});

// ─── 10. shop code accuracy (d) and test accounts off the rankings (f) ──────

describe('10. shop codes and excluded test accounts', () => {
  it('(d) a full weekly limit with too few coins answers INSUFFICIENT_COINS', async () => {
    const u = await seedUser();
    await seedProgress(u, { coins: 0 });
    // Slots held (e.g. by purchases in flight): the week's limit document is full.
    const weekKey = M.math.leagueWeekKey(new Date());
    await M.store.xpUpdate('xp_shop_limits', { _id: `${u.id}:streak_freeze:${weekKey}` }, { $set: { count: 2, userId: u.id, itemId: 'streak_freeze' } }, true);
    const r = await buy(u, 'streak_freeze', `k-${unique()}`);
    expect(r.status).toBe(400);
    expect(r.body.code ?? r.body.error?.code).toBe('INSUFFICIENT_COINS');
  });

  it('(f) qa.e2e / qa.xp accounts are left out of the leaderboards and leagues; staff are not', async () => {
    const qa = await seedUser({ email: `qa.xp.${unique()}@learnrithm.com` });
    const staff = await seedUser({ email: `qa.team.${unique()}@learnrithm.com` });
    const viewer = await seedUser();
    for (const u of [qa, staff]) expect((await saveQuiz(u)).status).toBe(200);
    await settle();
    for (const scope of ['weekly', 'all-time']) {
      const lb = await request(app).get(`/api/v2/leaderboard?scope=${scope}&limit=100`).set(...auth(viewer));
      expect(lb.status).toBe(200);
      const ids = lb.body.data.entries.map((e: any) => e.userId);
      expect(ids).not.toContain(qa.id);
      expect(ids).toContain(staff.id);
    }
    expect(await M.leagues.ensureLeagueMembership(qa.id)).toBeNull();
    const member = await M.store.xpFindOne('xp_league_members', { userId: qa.id });
    expect(member).toBeNull();
    const league = await request(app).get('/api/v2/league').set(...auth(qa));
    expect(league.status).toBe(200);
    expect(league.body.data?.joined ?? league.body.joined).toBe(false);
    expect(await M.store.xpFindOne('xp_league_members', { userId: staff.id })).toBeTruthy();
  });
});
