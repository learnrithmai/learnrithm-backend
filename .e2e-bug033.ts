/**
 * BUG-033 repro: "Recent Courses takes 2+ minutes to load."
 *
 * 1. Creates ONE test user (e2e-bug033-<rand>@learnrithm.test, E2E-TEST name).
 * 2. Seeds 3 courses with realistic content (sections shape + bare-array shape
 *    + empty-selectedSubtopics shape) via Prisma directly.
 * 3. Mints a frontend-session JWT and TIMES the real HTTP calls against the
 *    running dev server (http://127.0.0.1:5000):
 *      - GET /api/v2/course/dashboard?limit=10   (Recent Courses)
 *      - GET /api/v2/progress/progress            (stats)
 *      - GET /api/v2/quiz/dashboard?limit=10      (Recent Quizzes)
 * 4. Also times the handler's raw Prisma calls for comparison.
 * 5. READ-ONLY: replays the same timing for one existing real user (no writes).
 *
 * Run: npx tsx --env-file .env.development.local .e2e-bug033.ts
 */
import { PrismaClient } from "@prisma/client";
import jwt from "jsonwebtoken";

const prisma = new PrismaClient({ log: [] });
const BASE = "http://127.0.0.1:5000/api/v2";
const RAND = Math.random().toString(36).slice(2, 8);
const EMAIL = `e2e-bug033-${RAND}@learnrithm.test`;
const COURSE_IDS: string[] = [];

const sectionsContent = JSON.stringify({
  sections: [
    {
      title: "Module 1: Foundations",
      subtopics: Array.from({ length: 6 }, (_, i) => ({
        title: `Lesson 1.${i + 1}`,
        theory: `<p>Theory content for lesson 1.${i + 1}. ${"lorem ipsum ".repeat(120)}</p>`,
        objective: `Understand concept ${i + 1}`,
        done: i < 2, // 2 of 6 done => detail screen would show ~33-38%
      })),
    },
    {
      title: "Module 2: Advanced",
      subtopics: Array.from({ length: 5 }, (_, i) => ({
        title: `Lesson 2.${i + 1}`,
        theory: `<p>Theory content for lesson 2.${i + 1}. ${"lorem ipsum ".repeat(120)}</p>`,
        objective: `Understand advanced concept ${i + 1}`,
        done: false,
      })),
    },
  ],
});

// web-app save shape: bare array
const bareArrayContent = JSON.stringify([
  {
    title: "Module A",
    subtopics: Array.from({ length: 8 }, (_, i) => ({
      title: `A.${i + 1} Topic`,
      theory: `<p>${"content ".repeat(200)}</p>`,
      done: i < 3,
    })),
  },
]);

async function timedFetch(label: string, path: string, token: string, runs = 1) {
  const times: number[] = [];
  let lastStatus = 0;
  let lastBody = "";
  for (let i = 0; i < runs; i++) {
    const t0 = Date.now();
    try {
      const res = await fetch(`${BASE}${path}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      lastStatus = res.status;
      lastBody = (await res.text()).slice(0, 400);
    } catch (e: any) {
      lastStatus = -1;
      lastBody = e.message;
    }
    times.push(Date.now() - t0);
  }
  console.log(`${label} ${path} -> status=${lastStatus} times=${times.join(",")}ms`);
  if (lastStatus !== 200) console.log(`   body: ${lastBody}`);
  return { times, lastBody };
}

async function main() {
  // ── 1. test user ──
  const user = await prisma.user.create({
    data: {
      email: EMAIL,
      name: `E2E-TEST BUG033 ${RAND}`,
      method: "email",
      plan: "free",
      isVerified: true,
      createdAt: new Date(),
      lastLogin: new Date(),
    },
  });
  console.log(`TEST USER: ${user.id} ${EMAIL}`);

  // ── 2. seed courses ──
  const mk = async (title: string, mainTopic: string, subtopic: string, content: string, selected: string | null, progress: number) => {
    const c = await prisma.course.create({
      data: {
        title, mainTopic, subtopic, content,
        contentType: "text", difficulty: "beginner",
        userEmail: EMAIL, completed: false, progress,
        selectedSubtopics: selected,
        createdAt: new Date(), updatedAt: new Date(),
      },
    });
    COURSE_IDS.push(c.id);
    return c;
  };
  const sel1 = Array.from({ length: 11 }, (_, i) => `Lesson 1.${i + 1}`).concat(
    Array.from({ length: 5 }, (_, i) => `Lesson 2.${i + 1}`)
  );
  const c1 = await mk("E2E sections course", "Photosynthesis", "Light reactions", sectionsContent, sel1.join(","), 0);
  const c2 = await mk("E2E bare-array course", "Linear Algebra", "Matrices", bareArrayContent, "A.1 Topic,A.2 Topic,A.3 Topic", 0);
  const c3 = await mk("E2E no-selected course", "World History", "Ancient Rome", sectionsContent, null, 0);
  console.log(`SEEDED COURSES: ${COURSE_IDS.join(", ")}`);

  // ── 3. mint JWT + time the real dashboard calls ──
  const token = jwt.sign({ user: { id: user.id, email: EMAIL, name: user.name } }, process.env.JWT_SECRET as string, { expiresIn: "1h" });

  console.log("\n── timing the 3 dashboard calls (as the app fires them) ──");
  await timedFetch("course/dashboard", `/course/dashboard?limit=10`, token, 3);
  await timedFetch("progress/progress", `/progress/progress`, token, 3);
  await timedFetch("quiz/dashboard", `/quiz/dashboard?limit=10`, token, 3);

  // Cold-ish sequential full-suite timing (what Promise.all waits on)
  const t0 = Date.now();
  await Promise.all([
    fetch(`${BASE}/course/dashboard?limit=10`, { headers: { Authorization: `Bearer ${token}` } }),
    fetch(`${BASE}/progress/progress`, { headers: { Authorization: `Bearer ${token}` } }),
    fetch(`${BASE}/quiz/dashboard?limit=10`, { headers: { Authorization: `Bearer ${token}` } }),
  ]);
  console.log(`Promise.all wall-clock (parallel): ${Date.now() - t0}ms`);

  // ── 4. handler-shaped Prisma calls timed directly (server-side profile) ──
  console.log("\n── handler internals (direct Prisma, same queries as the handler) ──");
  let t = Date.now();
  const courses = await prisma.course.findMany({
    where: { userEmail: EMAIL },
    select: { id: true, title: true, mainTopic: true, subtopic: true, progress: true, completed: true, createdAt: true, updatedAt: true, contentType: true, difficulty: true, selectedSubtopics: true },
    orderBy: { createdAt: "desc" }, take: 10,
  });
  console.log(`course.findMany: ${Date.now() - t}ms (${courses.length} rows)`);
  const ids = courses.map((c) => c.id);
  t = Date.now();
  await prisma.topic.groupBy({ by: ["courseId"], where: { courseId: { in: ids } }, _count: { _all: true } });
  console.log(`topic.groupBy totals: ${Date.now() - t}ms`);
  t = Date.now();
  await prisma.topic.groupBy({ by: ["courseId"], where: { courseId: { in: ids }, lessonCompleted: true }, _count: { _all: true } });
  console.log(`topic.groupBy completed: ${Date.now() - t}ms`);
  t = Date.now();
  const subs = await prisma.subtopicCompletion.groupBy({ by: ["courseId"], where: { courseId: { in: ids }, userEmail: EMAIL, completed: true }, _count: { _all: true } });
  console.log(`subtopicCompletion.groupBy: ${Date.now() - t}ms (${subs.length} groups)`);

  // ── 5. READ-ONLY replay for a real existing user ──
  console.log("\n── READ-ONLY: existing real user ──");
  const real = await prisma.course.findFirst({
    where: { userEmail: { notIn: [EMAIL] } },
    orderBy: { createdAt: "desc" },
    select: { userEmail: true },
  });
  if (real?.userEmail) {
    const ru = await prisma.user.findUnique({ where: { email: real.userEmail } });
    if (ru) {
      const rtoken = jwt.sign({ user: { id: ru.id, email: ru.email } }, process.env.JWT_SECRET as string, { expiresIn: "1h" });
      const count = await prisma.course.count({ where: { userEmail: ru.email } });
      console.log(`real user: ${ru.email} courses=${count}`);
      await timedFetch("REAL course/dashboard", `/course/dashboard?limit=10`, rtoken, 2);
      await timedFetch("REAL progress/progress", `/progress/progress`, rtoken, 2);
    }
  }

  console.log(`\nCLEANUP IDS user=${user.id} courses=${COURSE_IDS.join(",")}`);
}

main()
  .catch((e) => { console.error("FATAL", e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
