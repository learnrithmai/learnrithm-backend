/* eslint-disable */
/**
 * LIVE end-to-end quiz-flow test — verifies the FULL award chain against prod:
 *   login (JWT) → POST /quiz/save-result (20% score = a fail) →
 *   XP awarded + streak advanced + daily tasks completed + QUIZ_COMPLETED event
 *   + notifications fired (XP / streak-extended pushes).
 *
 * SAFETY: Peter's account. Snapshot UserProgress (all fields) + restore EXACTLY
 * after. Delete every test-created row (QuizResult, XpEvent, UserDailyTask,
 * UserActivityEvent, NotificationLog, Device). Expo + OneSignal HTTP mocked so
 * no real push reaches a device. No scheduler. No other user touched.
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env.development.local') });

const axios = require('axios').default;
const MockAdapter = require('axios-mock-adapter').default;
const express = require('express');
const jwt = require('jsonwebtoken');
const supertest = require('supertest');

// ── mock Expo + OneSignal; count the sends per target ────────────────────────
let expoCalls = 0, oneSignalCalls = 0;
const mock = new MockAdapter(axios, { onNoMatch: 'passthrough' });
mock.onPost('https://exp.host/--/api/v2/push/send').reply(() => { expoCalls++; return [200, { data: [{ status: 'ok', id: `T${expoCalls}` }] }]; });
mock.onPost('https://exp.host/--/api/v2/push/getReceipts').reply(() => [200, { data: {} }]);
mock.onPost(/onesignal\.com/).reply(() => { oneSignalCalls++; return [200, { id: 'os-mock', recipients: 1 }]; });

const frontendSessionAuth = require('@/middleware/auth/frontendSessionAuth').default;
const quizRouter = require('@/routes/api/v2/quiz').default;
const prisma = require('@/config/db/prisma').default;

const app = express();
app.use(express.json());
app.use('/api/v2/quiz', quizRouter); // routes apply frontendSessionAuth per-route
const api = supertest(app);

const PETER_EMAIL = 'peter@learbrithm.com';
const results: { name: string; pass: boolean; detail: string }[] = [];
const check = (n: string, cond: boolean, d: string) => { results.push({ name: n, pass: cond, detail: d }); console.log(`${cond ? '✅' : '❌'} ${n} — ${d}`); };
const TEST_TOKEN = 'ExponentPushToken[TESTQUIZ00000000000000]';

// BigInt-safe snapshot of the mutable UserProgress fields.
const PROGRESS_FIELDS = ['currentStreak','maxStreak','lastActive','streakFreezeCount','lastBrokenStreak','streakBrokenAt','currentLevel','currentXp','coins','overallAccuracy','totalCorrectAnswers','totalQuestionsAnswered','totalQuizzesTaken','totalStudyTime','nextLevelThreshold','topicProgress'];

(async () => {
  const peter = await prisma.user.findUnique({ where: { email: PETER_EMAIL }, select: { id: true, email: true } });
  if (!peter) { console.error(`❌ ${PETER_EMAIL} not found`); process.exit(1); }
  const uid = peter.id;
  const token = jwt.sign({ sub: uid }, process.env.JWT_SECRET!, { expiresIn: '1h' });
  const H = { Authorization: `Bearer ${token}` };
  const now = new Date();
  const todayDate = new Date(now.getFullYear(), now.getMonth(), now.getDate());

  console.log(`\n=== LIVE quiz-flow as ${peter.email} (${uid}) ===`);
  // ── baseline snapshot ──
  const upBefore = await prisma.userProgress.findUnique({ where: { userId: uid } });
  const dailyBefore = await prisma.userDailyTask.findMany({ where: { userId: uid, date: todayDate } });
  const qrBefore = await prisma.quizResult.count({ where: { userId: uid } });
  const xpBefore = await prisma.xpEvent.count({ where: { userId: uid } });
  const evBefore = await prisma.userActivityEvent.count({ where: { userId: uid } });
  console.log(`Baseline: xp=${upBefore?.currentXp} streak=${upBefore?.currentStreak} level=${upBefore?.currentLevel} totalQuizzes=${upBefore?.totalQuizzesTaken}`);

  // register a test device so XP/streak pushes have a target
  await prisma.device.upsert({ where: { userId_pushToken: { userId: uid, pushToken: TEST_TOKEN } }, update: { isActive: true }, create: { userId: uid, pushToken: TEST_TOKEN, platform: 'ios', isActive: true } });

  let createdQuizResultId: string | null = null;
  try {
    const topic = `E2E-Fail-${now.getTime()}`;
    const r = await api.post('/api/v2/quiz/save-result').set(H).send({
      topic,
      score: 1,            // 1 of 5 correct → 20% → fail path
      totalQuestions: 5,
      questions: [
        { id: 0, question: 'q1', options: ['a', 'b', 'c', 'd'], correctAnswer: 'a', selectedAnswer: 'b', userAnswer: 'b', explanation: 'exp1', difficulty: 'easy', isCorrect: false, questionType: 'multiple_choice', educationLevel: 'high_school', isAiGenerated: false },
        { id: 1, question: 'q2', options: ['a', 'b', 'c', 'd'], correctAnswer: 'a', selectedAnswer: 'b', userAnswer: 'b', explanation: 'exp2', difficulty: 'easy', isCorrect: false, questionType: 'multiple_choice', educationLevel: 'high_school', isAiGenerated: false },
        { id: 2, question: 'q3', options: ['a', 'b', 'c', 'd'], correctAnswer: 'a', selectedAnswer: 'b', userAnswer: 'b', explanation: 'exp3', difficulty: 'easy', isCorrect: false, questionType: 'multiple_choice', educationLevel: 'high_school', isAiGenerated: false },
        { id: 3, question: 'q4', options: ['a', 'b', 'c', 'd'], correctAnswer: 'a', selectedAnswer: 'b', userAnswer: 'b', explanation: 'exp4', difficulty: 'easy', isCorrect: false, questionType: 'multiple_choice', educationLevel: 'high_school', isAiGenerated: false },
        { id: 4, question: 'q5', options: ['a', 'b', 'c', 'd'], correctAnswer: 'a', selectedAnswer: 'a', userAnswer: 'a', explanation: 'exp5', difficulty: 'easy', isCorrect: true, questionType: 'multiple_choice', educationLevel: 'high_school', isAiGenerated: false },
      ],
    });

    const body = r.body || {};
    check('POST /quiz/save-result → 200/201', r.status === 200 || r.status === 201, `http=${r.status}`);
    const xpEarned = body?.reward?.xpEarned ?? body?.xpEarned;
    const accuracy = body?.accuracy ?? body?.reward?.accuracy;
    const leveledUp = body?.reward?.leveledUp;
    console.log(`   response: accuracy=${accuracy} xpEarned=${xpEarned} leveledUp=${leveledUp} newLevel=${body?.reward?.newLevel}`);

    // ── after snapshot ──
    const upAfter = await prisma.userProgress.findUnique({ where: { userId: uid } });
    const dailyAfter = await prisma.userDailyTask.findMany({ where: { userId: uid, date: todayDate } });
    const qrAfter = await prisma.quizResult.count({ where: { userId: uid } });
    const xpAfterCount = await prisma.xpEvent.count({ where: { userId: uid } });
    const evAfter = await prisma.userActivityEvent.count({ where: { userId: uid } });

    // ── verification ──
    check('QuizResult row created', qrAfter === qrBefore + 1, `${qrBefore}→${qrAfter}`);
    const createdQR = await prisma.quizResult.findFirst({ where: { userId: uid, topic }, orderBy: { createdAt: 'desc' } });
    createdQuizResultId = createdQR?.id ?? null;
    check('  accuracy stored ~20% (1/5)', createdQR && Math.abs(Number(createdQR.accuracy) - 20) < 1, `accuracy=${createdQR?.accuracy}`);

    // XP: on an empty account (no prior UserProgress) the delta baseline is null,
    // so verify against the response + the created row's currentXp.
    const awarded = Number(xpEarned);
    const afterXp = Number(upAfter?.currentXp ?? 0);
    const beforeXp = Number(upBefore?.currentXp ?? 0);
    const xpOk = awarded > 0 && (upBefore ? afterXp === beforeXp + awarded : afterXp === awarded);
    check('XP awarded on completion (even on a fail)', xpOk, `response.xpEarned=${awarded} | currentXp ${upBefore?.currentXp ?? '∅'}→${upAfter?.currentXp}`);
    check('XpEvent row written (audit ledger)', xpAfterCount === xpBefore + 1, `${xpBefore}→${xpAfterCount}`);

    // Streak: the qualifying action registered if lastActive moved to now's day.
    const lastMoved = upBefore?.lastActive?.getTime() !== upAfter?.lastActive?.getTime();
    check('Streak qualifying-action registered (lastActive advanced)', !!lastMoved, `lastActive ${upBefore?.lastActive?.toISOString() ?? '∅'}→${upAfter?.lastActive?.toISOString()} | streak ${upBefore?.currentStreak ?? '∅'}→${upAfter?.currentStreak} (0 on a never-logged-in account; login sets it to 1)`);

    // Daily tasks: query rows created DURING this run (UTC date key, so query by createdAt not date).
    const dailyThisRun = await prisma.userDailyTask.findMany({ where: { userId: uid, createdAt: { gte: now } } });
    const types = dailyThisRun.map((d: any) => `${d.taskType}${d.completed ? '✓' : '✗'}(+${d.xpAwarded ?? 0}xp)`);
    check('Daily task `complete_quiz` auto-completed (+XP)', dailyThisRun.some((d: any) => d.taskType === 'complete_quiz' && d.completed), `tasks this run: ${types.join(', ') || 'none'}`);

    check('QUIZ_COMPLETED activity event recorded (NEW wiring)', evAfter === evBefore + 1, `events ${evBefore}→${evAfter}`);

    // notifications: streak-extended push should fire (streak advanced); XP push only on levelUp/≥100
    console.log(`   Expo push attempts: ${expoCalls} | OneSignal attempts: ${oneSignalCalls}`);
    check('Streak-extended notification fired (Expo send attempted)', expoCalls >= 1, `expo sends=${expoCalls}`);

  } catch (e: any) {
    check('UNEXPECTED EXCEPTION', false, e.stack || e.message);
  } finally {
    // ── FULL cleanup + exact restore ──
    try {
      // restore UserProgress to exact baseline (or delete if it didn't exist before)
      if (upBefore) {
        const restore: any = {};
        for (const f of PROGRESS_FIELDS) {
          if (f === 'topicProgress') restore.topicProgress = upBefore.topicProgress as any;
          else (restore as any)[f] = (upBefore as any)[f];
        }
        await prisma.userProgress.update({ where: { userId: uid }, data: restore });
      } else {
        await prisma.userProgress.deleteMany({ where: { userId: uid } });
      }
      if (createdQuizResultId) {
        await prisma.quizAnalysis.deleteMany({ where: { quizResultId: createdQuizResultId } }).catch(() => {});
        await prisma.quizReward.deleteMany({ where: { quizResultId: createdQuizResultId } }).catch(() => {});
        await prisma.xpEvent.deleteMany({ where: { userId: uid, source: 'quiz', sourceId: createdQuizResultId } }).catch(() => {});
        await prisma.quizResult.delete({ where: { id: createdQuizResultId } }).catch(() => {});
      }
      await prisma.userActivityEvent.deleteMany({ where: { userId: uid, createdAt: { gte: now } } });
      await prisma.userDailyTask.deleteMany({ where: { userId: uid, createdAt: { gte: now } } });
      await prisma.notificationLog.deleteMany({ where: { userId: uid, createdAt: { gte: now } } });
      await prisma.device.deleteMany({ where: { userId: uid, pushToken: { contains: 'TEST' } } });
      // verify restore
      const upEnd = await prisma.userProgress.findUnique({ where: { userId: uid } });
      const restored = upBefore && upEnd && Number(upEnd.currentXp) === Number(upBefore.currentXp) && Number(upEnd.currentStreak) === Number(upBefore.currentStreak);
      console.log(`\nCleanup: UserProgress restored=${restored} (xp=${upEnd?.currentXp}, streak=${upEnd?.currentStreak}); test rows deleted.`);
    } catch (e: any) { console.error('Cleanup failed:', e.message); }
    const passed = results.filter((r) => r.pass).length;
    console.log(`\n=== RESULT: ${passed}/${results.length} passed ===`);
    process.exit(passed === results.length ? 0 : 1);
  }
})();
