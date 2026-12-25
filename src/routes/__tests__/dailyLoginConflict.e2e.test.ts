/**
 * inc_133h5yt: "MongoDB failing: userProgress.update() ... write conflict".
 *
 * The app sends the first requests of the day in parallel, and each one grants
 * the same user's daily rewards. Real HTTP route, real Prisma client, a real
 * MongoDB replica set, reached through a proxy that adds a cloud database's
 * round-trip time: on a zero-latency mongod the transactions rarely overlap.
 *
 * Run: E2E_MONGO_VERSION=8.2.6 npx vitest run src/routes/__tests__/dailyLoginConflict.e2e.test.ts
 */
import net from 'node:net';
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import express from 'express';
import type { Express } from 'express';

vi.mock('@/services/oneSignalService', async (orig) => {
  const real = (await orig()) as Record<string, unknown>;
  return Object.fromEntries(Object.entries(real).map(([k, v]) => [k, typeof v === 'function' ? vi.fn(async () => undefined) : v]));
});

/* eslint-disable @typescript-eslint/no-explicit-any */
const ONE_WAY_MS = 15;
let mongod: MongoMemoryReplSet;
let proxy: net.Server;
let app: Express;
let prisma: any;
let ENV: any;
let watch: any;
const hits: string[] = [];
const load = (s: string) => import(/* @vite-ignore */ s);

function delayProxy(port: number): Promise<net.Server> {
  const server = net.createServer((client) => {
    const upstream = net.connect(port, '127.0.0.1');
    client.setNoDelay(true);
    upstream.setNoDelay(true);
    const pipe = (from: net.Socket, to: net.Socket) => {
      from.on('data', (b) => setTimeout(() => !to.destroyed && to.write(b), ONE_WAY_MS));
      from.on('close', () => to.destroy());
      from.on('error', () => to.destroy());
    };
    pipe(client, upstream);
    pipe(upstream, client);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

beforeAll(async () => {
  mongod = await MongoMemoryReplSet.create({
    binary: { version: process.env.E2E_MONGO_VERSION || '5.0.28' },
    replSet: { count: 1, storageEngine: 'wiredTiger' },
    instanceOpts: [{ launchTimeout: 60000 }],
  });
  proxy = await delayProxy(Number(new URL(mongod.getUri().replace('mongodb:', 'http:')).port));
  process.env.DATABASE_URL = `mongodb://127.0.0.1:${(proxy.address() as net.AddressInfo).port}/daily-login-conflict?directConnection=true`;

  const context = await load('../../services/monitoring/context');
  watch = await load('../../services/monitoring/dependencyWatch');
  const add = context.incidentStore.add.bind(context.incidentStore);
  context.incidentStore.add = (r: any) => {
    if (r.kind === 'dependency') hits.push(r.error?.message ?? '');
    return add(r);
  };
  prisma = (await load('../../config/db/prisma')).default;
  ENV = (await load('../../validations/envSchema')).ENV;
  const store = await load('../../services/xp/xpStore');
  app = express();
  app.use(express.json());
  app.use('/api/v2', (await load('../../routes/api/v2')).default);

  const uniq = (collection: string, key: Record<string, number>, name: string) =>
    prisma.$runCommandRaw({ createIndexes: collection, indexes: [{ key, name, unique: true }] });
  await uniq('UserProgress', { userId: 1 }, 'UserProgress_userId_key');
  await uniq('UserDailyTask', { userId: 1, date: 1, taskType: 1 }, 'UserDailyTask_userId_date_taskType_key');
  for (const c of ['XpEvent', 'NotificationLog', 'UserActivityEvent']) await prisma.$runCommandRaw({ create: c }).catch(() => undefined);
  await store.xpFind('xp_daily', {});
}, 240_000);

afterAll(async () => {
  await prisma?.$disconnect();
  proxy?.close();
  await mongod?.stop();
});

beforeEach(() => {
  hits.length = 0;
  watch.__resetDependencyWatch();
});

async function learnerWithStreak(streak = 3) {
  const email = `e2etest-login-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@test.com`;
  const yesterday = new Date(Date.now() - 86_400_000);
  const user = await prisma.user.create({
    data: {
      email, name: 'Learner', method: 'email', plan: 'free', isPro: false, isVerified: true, timezone: 'UTC',
      archived: false, createdAt: yesterday, lastLogin: yesterday, revenuecatEntitlements: [], notificationsEnabled: true,
    },
  });
  await prisma.userProgress.create({
    data: {
      userId: user.id, userEmail: email, currentXp: BigInt(0), currentLevel: BigInt(1), nextLevelThreshold: BigInt(100),
      coins: BigInt(0), currentStreak: BigInt(streak), maxStreak: BigInt(streak), overallAccuracy: 0,
      totalQuizzesTaken: BigInt(0), totalQuestionsAnswered: BigInt(0), totalCorrectAnswers: BigInt(0), totalStudyTime: BigInt(0),
      badges: [], lastActive: yesterday, topicProgress: {}, streakFreezeCount: 0,
    },
  });
  return { id: user.id as string, token: jwt.sign({ user: { id: user.id, email, name: 'Learner' } }, ENV.JWT_SECRET, { expiresIn: '1h' }) };
}

describe('parallel first requests of the day', () => {
  for (const n of [2, 5]) {
    it(`${n} parallel daily_login calls: all succeed, rewards are paid once, and MongoDB is not reported as failing`, async () => {
      const u = await learnerWithStreak();
      const res = await Promise.all(
        Array.from({ length: n }, () => request(app).post('/api/v2/user/daily-tasks/daily_login/complete').set('Authorization', `Bearer ${u.token}`).send({}))
      );
      const events = await prisma.xpEvent.findMany({ where: { userId: u.id } });
      const tasks = await prisma.userDailyTask.findMany({ where: { userId: u.id } });
      const progress = await prisma.userProgress.findUnique({ where: { userId: u.id } });
      const xpRows = events.filter((e: any) => e.metadata?.unit === 'xp');
      if (process.env.SHOW) console.info(n, res.map((r) => r.status), { conflicts: hits.length, xpRows: xpRows.map((e: any) => e.sourceId), xp: Number(progress.currentXp), streak: Number(progress.currentStreak) });

      expect(res.map((r) => r.status)).toEqual(Array(n).fill(200));
      expect(xpRows.map((e: any) => e.sourceId.replace(/-\d{4}.*/, '')).sort()).toEqual(['daily_login', 'maintain_streak']);
      expect(Number(progress.currentXp)).toBe(xpRows.reduce((s: number, e: any) => s + Number(e.amount), 0));
      expect(Number(progress.currentStreak)).toBe(4);
      expect(tasks.filter((t: any) => t.completed)).toHaveLength(2);
      expect(hits).toEqual([]);
    });
  }
});

describe('one daily login that reaches a streak milestone', () => {
  // The milestone coins and the maintain_streak task both write the learner's
  // UserProgress row. The overlap is a matter of milliseconds, so several
  // learners (who never share a row) log in once each.
  for (const [before, coins] of [[2, 20], [6, 50]] as const) {
    it(`streak ${before} -> ${before + 1}: coins and tasks are paid once, and MongoDB is not reported as failing`, async () => {
      await Promise.all(Array.from({ length: 6 }, async () => {
        const u = await learnerWithStreak(before);
        const res = await request(app).post('/api/v2/user/daily-tasks/daily_login/complete').set('Authorization', `Bearer ${u.token}`).send({});
        const milestones = () => prisma.xpEvent.findMany({ where: { userId: u.id, sourceId: { contains: `milestone-${before + 1}-` } } });
        await vi.waitFor(async () => expect(await milestones()).toHaveLength(1), { timeout: 10_000, interval: 100 });
        const progress = await prisma.userProgress.findUnique({ where: { userId: u.id } });
        const tasks = await prisma.userDailyTask.findMany({ where: { userId: u.id } });
        const coinEvents = await prisma.xpEvent.findMany({ where: { userId: u.id, source: 'coin_earn' } });

        expect(res.status).toBe(200);
        expect(Number((await milestones())[0].amount)).toBe(coins);
        expect(Number(progress.coins)).toBe(coinEvents.reduce((sum: number, e: any) => sum + Number(e.amount), 0));
        expect(Number(progress.currentStreak)).toBe(before + 1);
        expect(tasks.filter((t: any) => t.completed)).toHaveLength(2);
      }));
      if (process.env.SHOW) console.info(`streak ${before} -> ${before + 1}`, { conflicts: hits.length });
      expect(hits).toEqual([]);
    });
  }
});
