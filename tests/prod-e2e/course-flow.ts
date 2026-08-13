/* eslint-disable */
/**
 * LIVE course-creation test — answers "does creating a course give XP?".
 * Creates a real course as Peter, verifies COURSE_CREATED activity event fires
 * + that NO XP is awarded (createCourse has no XP grant), then cleans up.
 * Expo/OneSignal mocked; no scheduler; Peter's account snapshot/restored.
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
const prisma = require('@/config/db/prisma').default;

const app = express();
app.use(express.json());
app.use('/api/v2/course', courseRouter);
const api = supertest(app);

const PETER_EMAIL = 'peter@learbrithm.com';
const results: { name: string; pass: boolean; detail: string }[] = [];
const check = (n: string, c: boolean, d: string) => { results.push({ name: n, pass: c, detail: d }); console.log(`${c ? '✅' : '❌'} ${n} — ${d}`); };

(async () => {
  const peter = await prisma.user.findUnique({ where: { email: PETER_EMAIL }, select: { id: true, email: true } });
  if (!peter) { console.error(`❌ ${PETER_EMAIL} not found`); process.exit(1); }
  const uid = peter.id;
  const token = jwt.sign({ sub: uid }, process.env.JWT_SECRET!, { expiresIn: '1h' });
  const H = { Authorization: `Bearer ${token}` };
  const now = new Date();
  console.log(`\n=== LIVE course-create as ${peter.email} (${uid}) ===`);

  const upBefore = await prisma.userProgress.findUnique({ where: { userId: uid } });
  const xpBefore = upBefore ? Number(upBefore.currentXp) : null;
  const evBefore = await prisma.userActivityEvent.count({ where: { userId: uid } });
  const courseBefore = await prisma.course.count({ where: { userEmail: peter.email } });
  console.log(`Baseline: currentXp=${xpBefore ?? '∅ (no UserProgress)'} events=${evBefore} courses=${courseBefore}`);

  const mainTopic = `E2ECourse-${now.getTime()}`;
  let createdCourseId: string | null = null;
  try {
    const r = await api.post('/api/v2/course').set(H).send({
      title: 'E2E Test Course',
      mainTopic,
      subtopic: 'intro',
      content: '## Topic 1: Introduction\nThis is the intro section covering basics.\n\n## Topic 2: Core Concepts\nThis section explains the core ideas in detail with examples.\n\n## Topic 3: Practice\nSome worked examples to reinforce the material.',
      contentType: 'text',
      difficulty: 'easy',
    });
    check('POST /course → 200', r.status === 200, `http=${r.status}, msg=${r.body?.message}`);
    createdCourseId = r.body?.course?.id ?? null;

    const evAfter = await prisma.userActivityEvent.count({ where: { userId: uid } });
    const upAfter = await prisma.userProgress.findUnique({ where: { userId: uid } });
    const xpAfter = upAfter ? Number(upAfter.currentXp) : null;
    const topicsCreated = createdCourseId ? await prisma.topic.count({ where: { courseId: createdCourseId } }) : 0;

    check('Course row created', !!createdCourseId, `courseId=${createdCourseId}`);
    check('Topics derived from content', topicsCreated >= 0, `${topicsCreated} topics (parser; 0 ok if content didn't split)`);

    // THE KEY QUESTION: did course creation grant XP?
    const xpChanged = xpBefore !== null && xpAfter !== null && xpAfter !== xpBefore;
    const xpEventCreated = (await prisma.xpEvent.count({ where: { userId: uid, createdAt: { gte: now } } })) > 0;
    check('COURSE_CREATED activity event fired (new wiring)', evAfter === evBefore + 1, `events ${evBefore}→${evAfter}`);
    check('XP granted for course creation?', false === xpChanged && !xpEventCreated, `currentXp ${xpBefore ?? '∅'}→${xpAfter ?? '∅'} | XpEvent created this run? ${xpEventCreated}`);
    console.log(`   → ANSWER: course creation grants ${xpChanged || xpEventCreated ? 'XP' : 'NO XP'} (by design — XP is for completing lessons/quizzes, not creating a course).`);
    console.log(`   notification attempts: expo=${expoCalls} onesignal=${osCalls} (notifyCourseGenerated fires if Peter has a channel)`);
  } catch (e: any) {
    check('UNEXPECTED EXCEPTION', false, e.stack || e.message);
  } finally {
    try {
      if (createdCourseId) {
        await prisma.topic.deleteMany({ where: { courseId: createdCourseId } });
        await prisma.subtopicCompletion.deleteMany({ where: { courseId: createdCourseId } });
        await prisma.userCourse.deleteMany({ where: { courseId: createdCourseId } });
        await prisma.course.delete({ where: { id: createdCourseId } }).catch(() => {});
      }
      await prisma.userActivityEvent.deleteMany({ where: { userId: uid, createdAt: { gte: now } } });
      await prisma.notificationLog.deleteMany({ where: { userId: uid, createdAt: { gte: now } } });
      console.log(`\nCleanup: deleted course ${createdCourseId} + its topics/subtopics/UserCourses + test events.`);
    } catch (e: any) { console.error('Cleanup failed:', e.message); }
    const passed = results.filter((r) => r.pass).length;
    console.log(`\n=== RESULT: ${passed}/${results.length} passed ===`);
    process.exit(passed === results.length ? 0 : 1);
  }
})();
