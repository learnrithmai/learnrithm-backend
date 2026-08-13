/* eslint-disabled */
/**
 * LIVE course-completion test — the real "complete a course" flow as Peter:
 *   1. create a course
 *   2. complete a LESSON in it (POST /quiz-flow/complete) — the XP-granting path
 *   3. mark the COURSE complete (POST /course/:id/complete) — certificate, no XP
 * Verifies XP, streak, daily task, COURSE_LESSON_COMPLETED event, notifications,
 * and the certificate. Full snapshot/restore + cleanup. Expo/OneSignal mocked.
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env.development.local') });

const axios = require('axios').default;
const MockAdapter = require('axios-mock-adapter').default;
const express = require('express');
const jwt = require('jsonwebtoken');
const supertest = require('supertest');

const mock = new MockAdapter(axios, { onNoMatch: 'passthrough' });
let expoCalls = 0, osCalls = 0;
mock.onPost('https://exp.host/--/api/v2/push/send').reply(() => { expoCalls++; return [200, { data: [{ status: 'ok', id: `T${expoCalls}` }] }]; });
mock.onPost(/onesignal\.com/).reply(() => { osCalls++; return [200, { id: 'os-mock' }]; });

const frontendSessionAuth = require('@/middleware/auth/frontendSessionAuth').default;
const courseRouter = require('@/routes/api/v2/course').default;
const quizFlowRouter = require('@/routes/api/v2/quizFlow').default;
const prisma = require('@/config/db/prisma').default;

const app = express();
app.use(express.json());
app.use('/api/v2/course', courseRouter);
app.use('/api/v2/quiz-flow', quizFlowRouter);
const api = supertest(app);

const PETER_EMAIL = 'peter@learbrithm.com';
const results: { name: string; pass: boolean; detail: string }[] = [];
const check = (n: string, c: boolean, d: string) => { results.push({ name: n, pass: c, detail: d }); console.log(`${c ? '✅' : '❌'} ${n} — ${d}`); };
const PROGRESS_FIELDS = ['currentStreak','maxStreak','lastActive','streakFreezeCount','lastBrokenStreak','streakBrokenAt','currentLevel','currentXp','coins','overallAccuracy','totalCorrectAnswers','totalQuestionsAnswered','totalQuizzesTaken','totalStudyTime','nextLevelThreshold','topicProgress'];

(async () => {
  const peter = await prisma.user.findUnique({ where: { email: PETER_EMAIL }, select: { id: true, email: true } });
  if (!peter) { console.error(`❌ ${PETER_EMAIL} not found`); process.exit(1); }
  const uid = peter.id;
  const token = jwt.sign({ sub: uid }, process.env.JWT_SECRET!, { expiresIn: '1h' });
  const H = { Authorization: `Bearer ${token}` };
  const now = new Date();
  console.log(`\n=== LIVE course-complete as ${peter.email} (${uid}) ===`);

  const upBefore = await prisma.userProgress.findUnique({ where: { userId: uid } });
  const evBefore = await prisma.userActivityEvent.count({ where: { userId: uid } });
  console.log(`Baseline: currentXp=${upBefore?.currentXp ?? '∅'} streak=${upBefore?.currentStreak ?? '∅'} events=${evBefore}`);

  const mainTopic = `E2EComplete-${now.getTime()}`;
  let courseId: string | null = null;
  let certId: string | null = null;
  try {
    // 1) create course
    let r = await api.post('/api/v2/course').set(H).send({ title: 'E2E Complete Course', mainTopic, subtopic: 'intro', content: '## Intro\nLesson content here.\n\n## Core\nCore material.', contentType: 'text', difficulty: 'easy' });
    courseId = r.body?.course?.id ?? null;
    check('1. create course', !!courseId, `courseId=${courseId} http=${r.status}`);

    // 2) complete a LESSON (the XP-granting path) — passing score
    expoCalls = 0; osCalls = 0;
    r = await api.post('/api/v2/quiz-flow/complete').set(H).send({
      topic: mainTopic, subtopic: 'intro', quizScore: 80, totalQuestions: 5, accuracy: 80, difficulty: 'easy',
    });
    const lessonBody = r.body || {};
    const lessonXp = lessonBody?.applied?.xpAwarded ?? lessonBody?.award?.total ?? lessonBody?.xpEarned ?? lessonBody?.reward?.xpEarned;
    check('2. POST /quiz-flow/complete (lesson) → 200/201', r.status === 200 || r.status === 201, `http=${r.status}`);
    console.log(`   lesson response keys: ${Object.keys(lessonBody).slice(0,12).join(',')} | xp field=${lessonXp}`);

    const upAfterLesson = await prisma.userProgress.findUnique({ where: { userId: uid } });
    const lessonXpDelta = upAfterLesson && upBefore ? Number(upAfterLesson.currentXp) - Number(upBefore.currentXp) : Number(upAfterLesson?.currentXp ?? 0);
    const xpEventLesson = await prisma.xpEvent.count({ where: { userId: uid, createdAt: { gte: now } } });
    check('   → XP awarded for lesson completion', lessonXpDelta > 0, `Δxp=+${lessonXpDelta} (currentXp ${upBefore?.currentXp ?? '∅'}→${upAfterLesson?.currentXp}) | XpEvent this run=${xpEventLesson}`);
    const evAfterLesson = await prisma.userActivityEvent.count({ where: { userId: uid } });
    check('   → COURSE_LESSON_COMPLETED event recorded (new wiring)', evAfterLesson === evBefore + 1, `events ${evBefore}→${evAfterLesson}`);
    const dtLesson = await prisma.userDailyTask.findMany({ where: { userId: uid, createdAt: { gte: now } } });
    check('   → daily task complete_lesson completed (+XP)', dtLesson.some((d: any) => d.taskType === 'complete_lesson' && d.completed), `tasks: ${dtLesson.map((d:any)=>`${d.taskType}✓(+${d.xpAwarded||0})`).join(',') || 'none'}`);
    check('   → XP and/or streak notification fired', expoCalls + osCalls > 0, `expo=${expoCalls} onesignal=${osCalls}`);

    // 3) complete the COURSE (certificate, no XP)
    const xpBeforeComplete = (await prisma.userProgress.findUnique({ where: { userId: uid } }))?.currentXp;
    r = await api.post(`/api/v2/course/${courseId}/complete`).set(H);
    certId = r.body?.certificateId ?? null;
    check('3. POST /course/:id/complete → 200', r.status === 200, `http=${r.status} msg=${r.body?.message}`);
    const courseAfter = await prisma.course.findUnique({ where: { id: courseId! } });
    check('   → course marked completed + progress 100', courseAfter?.completed === true && Number(courseAfter?.progress) === 100, `completed=${courseAfter?.completed} progress=${courseAfter?.progress}`);
    check('   → certificate generated', !!certId, `certificateId=${certId} verify=${r.body?.verifyUrl}`);
    const xpAfterComplete = (await prisma.userProgress.findUnique({ where: { userId: uid } }))?.currentXp;
    check('   → course completion grants NO extra XP (by design)', Number(xpAfterComplete) === Number(xpBeforeComplete), `currentXp ${xpBeforeComplete}→${xpAfterComplete}`);

  } catch (e: any) {
    check('UNEXPECTED EXCEPTION', false, e.stack || e.message);
  } finally {
    try {
      if (upBefore) {
        const restore: any = {};
        for (const f of PROGRESS_FIELDS) (restore as any)[f] = f === 'topicProgress' ? (upBefore.topicProgress as any) : (upBefore as any)[f];
        await prisma.userProgress.update({ where: { userId: uid }, data: restore });
      } else { await prisma.userProgress.deleteMany({ where: { userId: uid } }); }
      if (courseId) {
        if (certId) await prisma.certificate.delete({ where: { id: certId } }).catch(() => {});
        await prisma.assignment.deleteMany({ where: { userId: uid, createdAt: { gte: now } } }).catch(() => {});
        await prisma.topic.deleteMany({ where: { courseId } });
        await prisma.subtopicCompletion.deleteMany({ where: { courseId } });
        await prisma.userCourse.deleteMany({ where: { courseId } });
        await prisma.course.delete({ where: { id: courseId } }).catch(() => {});
      }
      await prisma.xpEvent.deleteMany({ where: { userId: uid, createdAt: { gte: now } } });
      await prisma.userDailyTask.deleteMany({ where: { userId: uid, createdAt: { gte: now } } });
      await prisma.userActivityEvent.deleteMany({ where: { userId: uid, createdAt: { gte: now } } });
      await prisma.notificationLog.deleteMany({ where: { userId: uid, createdAt: { gte: now } } });
      const upEnd = await prisma.userProgress.findUnique({ where: { userId: uid } });
      console.log(`\nCleanup done. UserProgress restored to baseline (xp=${upEnd?.currentXp ?? '∅'}, streak=${upEnd?.currentStreak ?? '∅'}). Course + cert + topics + XpEvents + tasks + events deleted.`);
    } catch (e: any) { console.error('Cleanup failed:', e.message); }
    const passed = results.filter((r) => r.pass).length;
    console.log(`\n=== RESULT: ${passed}/${results.length} passed ===`);
    process.exit(passed === results.length ? 0 : 1);
  }
})();
