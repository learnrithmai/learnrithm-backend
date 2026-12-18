/**
 * Guided study sessions — END-TO-END over the real routes.
 *
 * REAL routes and middleware (session auth, rate limiter), REAL Prisma, the
 * real streak service and daily-task code against an in-process MongoDB
 * replica set (same boot strategy as certificate.e2e). The only fake is the
 * AI writer. Time is moved by back-dating the stored session start, since the
 * route measures a session on the server clock.
 *
 * What it proves: a finished session advances the streak, logs study time and
 * ticks the daily tasks even when the progress row was created the way the
 * quiz-save paths create it (streak 0, last active today: the case that left
 * the streak at 0); a plan "completed" seconds later pays nothing; the exit
 * quiz's key never reaches the client; an exam gets a syllabus, a distinct
 * subtopic per day and an honest readiness.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import express from 'express';
import type { Express } from 'express';
import { fakeAi } from '../../services/study/__tests__/fakeAi';

const ai = vi.hoisted(() => ({ generateQuiz: vi.fn(), chatCompletion: vi.fn() }));
vi.mock('@/services/openai/openaiService', () => ({ default: ai, openaiService: ai }));

let prisma: typeof import('@/config/db/prisma').default;
let ENV: typeof import('@/validations/envSchema').ENV;
let mongod: MongoMemoryReplSet;
let app: Express;

const SYLLABUS = ['Cell structure', 'Enzymes', 'Respiration', 'Photosynthesis', 'Genetics', 'Ecology'];

beforeAll(async () => {
  mongod = await MongoMemoryReplSet.create({
    binary: { version: process.env.E2E_MONGO_VERSION || '5.0.28' },
    replSet: { count: 1, storageEngine: 'wiredTiger' },
    instanceOpts: [{ launchTimeout: 60000 }],
  });
  process.env.DATABASE_URL = mongod.getUri('learnrithm-study-e2e');

  const [prismaMod, routerMod, envMod] = await Promise.all(
    (['../../config/db/prisma', '../../routes/api/v2', '../../validations/envSchema'] as const).map(
      (s) => import(/* @vite-ignore */ s),
    ),
  );
  prisma = prismaMod.default;
  ENV = envMod.ENV;
  app = express();
  app.set('trust proxy', true);
  app.use(express.json({ limit: '10mb' }));
  app.use('/api/v2', routerMod.default);
  // `prisma db push` never runs here: create the unique indexes the code relies on.
  await prisma.$runCommandRaw({ createIndexes: 'UserProgress', indexes: [{ key: { userId: 1 }, name: 'UserProgress_userId_key', unique: true }] });
  await prisma.$runCommandRaw({
    createIndexes: 'UserDailyTask',
    indexes: [{ key: { userId: 1, date: 1, taskType: 1 }, name: 'UserDailyTask_userId_date_taskType_key', unique: true }],
  });
  ai.chatCompletion.mockImplementation(fakeAi({ syllabus: SYLLABUS }).chat as never);
}, 240_000);

afterAll(async () => {
  await prisma?.$disconnect();
  await mongod?.stop();
});

const unique = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
interface TestUser { id: string; email: string; token: string }

async function seedUser(): Promise<TestUser> {
  const email = `e2etest-study-${unique()}@test.com`;
  const user = await prisma.user.create({
    data: {
      email, name: 'Study Tester', method: 'email', plan: 'free', isVerified: true, timezone: 'UTC',
      archived: false, createdAt: new Date(), lastLogin: new Date(), revenuecatEntitlements: [],
    } as any,
  });
  const token = jwt.sign({ user: { id: user.id, email, name: user.name } }, ENV.JWT_SECRET, { expiresIn: '1h' });
  return { id: user.id, email, token };
}

/** The progress row exactly as the quiz-save paths create it: streak 0, last active = start of today. */
async function seedQuizSaveProgress(u: TestUser) {
  await prisma.userProgress.create({
    data: {
      userId: u.id, userEmail: u.email, currentXp: BigInt(0), currentLevel: BigInt(1), nextLevelThreshold: BigInt(100), coins: BigInt(0),
      currentStreak: BigInt(0), maxStreak: BigInt(0), overallAccuracy: 0, totalQuizzesTaken: BigInt(0), totalQuestionsAnswered: BigInt(0),
      totalCorrectAnswers: BigInt(0), totalStudyTime: BigInt(0), badges: [], lastActive: new Date(), topicProgress: {},
    } as any,
  });
}

const auth = (u: TestUser) => ['Authorization', `Bearer ${u.token}`] as [string, string];
const api = {
  plan: (u: TestUser, body: unknown) => request(app).post('/api/v2/study/sessions/plan').set(...auth(u)).send(body as object),
  complete: (u: TestUser, id: string, body: unknown) => request(app).post(`/api/v2/study/sessions/${id}/complete`).set(...auth(u)).send(body as object),
  createExam: (u: TestUser, body: unknown) => request(app).post('/api/v2/study/exams').set(...auth(u)).send(body as object),
  exams: (u: TestUser) => request(app).get('/api/v2/study/exams').set(...auth(u)),
  today: (u: TestUser) => request(app).get('/api/v2/study/today').set(...auth(u)),
};

async function session(id: string): Promise<any> {
  const res = (await prisma.$runCommandRaw({ find: 'study_sessions', filter: { _id: id }, limit: 1 })) as any;
  return res.cursor.firstBatch[0];
}

/** Pretend the plan was handed out `minutes` ago. */
async function backdate(id: string, minutes: number) {
  const ms = Date.now() - minutes * 60_000;
  await prisma.$runCommandRaw({ update: 'study_sessions', updates: [{ q: { _id: id }, u: { $set: { startedAtMs: ms, createdAtMs: ms } } }] });
}

const rightAnswers = async (id: string) => (await session(id)).prove.map((q: any) => q.correctIndex);
const progress = (u: TestUser) => prisma.userProgress.findUnique({ where: { userId: u.id } });
const xpEvents = (u: TestUser) => prisma.xpEvent.findMany({ where: { userId: u.id, source: 'study_session' } });
const tasks = async (u: TestUser) => (await prisma.userDailyTask.findMany({ where: { userId: u.id, completed: true } })).map((t) => t.taskType).sort();

describe('study sessions over the real routes', () => {
  it('requires a session', async () => {
    expect((await request(app).post('/api/v2/study/sessions/plan').send({ minutes: 10, goal: { type: 'topic', topic: 'x' } })).status).toBe(401);
  });

  it('a finished session starts the streak, logs study time and ticks the daily tasks, for a progress row left at streak 0 / active today', async () => {
    const u = await seedUser();
    await seedQuizSaveProgress(u);
    expect(Number((await progress(u))!.currentStreak)).toBe(0);

    const plan = await api.plan(u, { minutes: 10, goal: { type: 'topic', topic: 'Cell division' } });
    expect(plan.status).toBe(200);
    expect(plan.body.learn.kind).toBe('notes');
    expect(plan.body.learn.sections).toHaveLength(2);
    expect(plan.body.practise.questions).toHaveLength(3);
    expect(plan.body.prove.questions).toHaveLength(3);
    expect(JSON.stringify(plan.body.prove)).not.toMatch(/correctIndex|explanation|optionNotes/);
    expect(plan.body.xp).toMatchObject({ pass: 10, perCorrect: 5, minimumMinutes: 5 });

    await backdate(plan.body.sessionId, 10);
    const done = await api.complete(u, plan.body.sessionId, { learnDone: true, practiseScore: 1, proveAnswers: await rightAnswers(plan.body.sessionId), minutesFocused: 0 });
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ passed: true, streakDays: 1, minutesFocused: 10, fullCompletion: true, streakCounted: true });
    // 25 is the session's base XP; the shared award adds the streak bonus and the day's first-session 2x
    expect(done.body.award.breakdown).toMatchObject({ base: 25, firstSessionMultiplier: 2 });
    expect(done.body.xp).toBe(done.body.award.xp);
    expect(done.body.xp).toBeGreaterThanOrEqual(25 * 2);

    const p = await progress(u);
    expect(Number(p!.currentStreak)).toBe(1);
    expect(Number(p!.maxStreak)).toBe(1);
    expect(Number(p!.totalStudyTime)).toBe(600);
    expect(await tasks(u)).toEqual(['complete_lesson', 'maintain_streak']);
    // the session award + 15 "Keep Your Streak" + 20 "Complete a Lesson"
    expect(Number(p!.currentXp)).toBe(done.body.xp + 15 + 20);
    expect(await xpEvents(u)).toHaveLength(1);

    // replay: same summary, nothing credited twice
    const again = await api.complete(u, plan.body.sessionId, { proveAnswers: await rightAnswers(plan.body.sessionId) });
    expect(again.body.xp).toBe(done.body.xp);
    expect(Number((await progress(u))!.currentXp)).toBe(done.body.xp + 15 + 20);
    expect(Number((await progress(u))!.totalStudyTime)).toBe(600);
  });

  it('a brand-new account with no progress row gets one, and the streak starts', async () => {
    const u = await seedUser();
    const plan = await api.plan(u, { minutes: 10, goal: { type: 'topic', topic: 'Osmosis' } });
    await backdate(plan.body.sessionId, 6);
    const done = await api.complete(u, plan.body.sessionId, { learnDone: true, proveAnswers: await rightAnswers(plan.body.sessionId) });
    expect(done.body).toMatchObject({ streakDays: 1, minutesFocused: 6, fullCompletion: true });
    // 15 is the session's base XP; the shared award adds the streak bonus and the day's first-session 2x
    expect(done.body.award.breakdown).toMatchObject({ base: 15, firstSessionMultiplier: 2 });
    expect(done.body.xp).toBe(done.body.award.xp);
    expect(done.body.xp).toBeGreaterThanOrEqual(15 * 2);
    expect(Number((await progress(u))!.totalStudyTime)).toBe(360);
  });

  it('the reported exploit: a 45-minute plan completed seconds later with minutesFocused 0 pays no XP and counts for nothing', async () => {
    const u = await seedUser();
    await seedQuizSaveProgress(u);
    const plan = await api.plan(u, { minutes: 45, goal: { type: 'topic', topic: 'Genetics' } });
    expect(plan.status).toBe(200);
    const done = await api.complete(u, plan.body.sessionId, { learnDone: true, proveAnswers: await rightAnswers(plan.body.sessionId), minutesFocused: 0 });
    expect(done.status).toBe(200);
    // passing still unlocks
    expect(done.body).toMatchObject({ passed: true, proveScore: 100, xp: 0, minutesFocused: 0, fullCompletion: false, streakCounted: false, streakDays: 0 });
    expect(done.body.xpDetail).toMatchObject({ potential: 85, timeShare: 0 });
    expect(done.body.timing.minimumMinutes).toBe(23);
    expect(await xpEvents(u)).toHaveLength(0);
    const p = await progress(u);
    expect(Number(p!.currentXp)).toBe(0);
    expect(Number(p!.totalStudyTime)).toBe(0);
    expect(await tasks(u)).toEqual([]);

    // claiming 45 focused minutes changes nothing: the server measures the time
    const second = await api.plan(u, { minutes: 45, goal: { type: 'topic', topic: 'Ecology' } });
    const lied = await api.complete(u, second.body.sessionId, { proveAnswers: await rightAnswers(second.body.sessionId), minutesFocused: 45 });
    expect(lied.body).toMatchObject({ xp: 0, minutesFocused: 0 });
  });

  it('an early pass pays for the minutes spent', async () => {
    const u = await seedUser();
    const plan = await api.plan(u, { minutes: 45, goal: { type: 'topic', topic: 'Respiration' } });
    await backdate(plan.body.sessionId, 9);
    const done = await api.complete(u, plan.body.sessionId, { learnDone: true, proveAnswers: await rightAnswers(plan.body.sessionId) });
    // 85 × 9/45
    expect(done.body).toMatchObject({ passed: true, minutesFocused: 9, fullCompletion: false, streakCounted: true, streakDays: 1 });
    // 17 is the session's base XP; the shared award adds the streak bonus and the day's first-session 2x
    expect(done.body.award.breakdown).toMatchObject({ base: 17, firstSessionMultiplier: 2 });
    expect(done.body.xp).toBe(done.body.award.xp);
    expect(done.body.xp).toBeGreaterThanOrEqual(17 * 2);
    expect(await tasks(u)).toEqual(['maintain_streak']);
  });

  it('exam: a syllabus, a different subtopic each day ending in mixed revision, and readiness from evidence', async () => {
    const u = await seedUser();
    const date = new Date(Date.now() + 8 * 86_400_000).toISOString().slice(0, 10);
    const created = await api.createExam(u, { subject: 'Biology', examDate: date });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ subject: 'Biology', daysLeft: 8, readiness: 0, readinessStatus: 'not_enough_data' });
    const titles = created.body.plan.map((d: any) => d.title);
    expect(titles).toEqual([...SYLLABUS, 'Mixed revision: Biology', 'Final mixed revision: Biology']);

    const plan = await api.plan(u, { minutes: 25, goal: { type: 'exam', examId: created.body.id } });
    expect(plan.body).toMatchObject({ title: 'Cell structure', topic: 'Cell structure' });
    expect(plan.body.learn.sections).toHaveLength(3);

    await backdate(plan.body.sessionId, 25);
    const answers = await rightAnswers(plan.body.sessionId);
    const done = await api.complete(u, plan.body.sessionId, { learnDone: true, proveAnswers: answers });
    expect(done.body).toMatchObject({ passed: true, fullCompletion: true });
    // 50 is the session's base XP; the shared award adds the streak bonus and the day's first-session 2x
    expect(done.body.award.breakdown).toMatchObject({ base: 50, firstSessionMultiplier: 2 });
    expect(done.body.xp).toBe(done.body.award.xp);
    expect(done.body.xp).toBeGreaterThanOrEqual(50 * 2);
    // one of six parts covered, one perfect exit quiz (confidence 1/3) → round(100 × (0.5/6 + 0.5/3))
    expect(done.body.readiness).toMatchObject({ subject: 'Biology', before: 0, after: 25, status: 'ok' });
    expect(done.body.nextSession).toMatchObject({ title: 'Enzymes', when: 'tomorrow' });

    const today = await api.today(u);
    expect(today.body.session).toMatchObject({ title: 'Cell structure', done: true });
    expect(today.body.exam).toMatchObject({ readiness: 25, readinessStatus: 'ok' });
    const list = await api.exams(u);
    expect(list.body.exams[0].plan.slice(0, 3).map((d: any) => d.title)).toEqual(['Cell structure', 'Enzymes', 'Respiration']);
  });
});
