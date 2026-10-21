/**
 * BUG-034 repro: "Course shows 0% on dashboard/Recent Courses but 38% in the course."
 *
 * Reuses the E2E-TEST user from .e2e-bug033.ts (or creates it if missing).
 * Seeds ONE sections-shaped course: 16 lessons, 6 done (6/16 = 37.5% -> the
 * detail screen rounds to 38%, exactly the reported number).
 *
 * Then compares, over real HTTP against the running dev server:
 *   - DASHBOARD %  = GET /course/dashboard        (course-controller listDashboardCourses)
 *   - DETAIL %     = GET /course/:id/topics       (topicControllerSimple; the expo
 *                    detail screen feeds this into progressTracking.calculateOverallProgress)
 * across the three real completion write paths:
 *   1. none (baseline: content.done flags only)
 *   2. mobile:  POST /topic/lesson-m-l/complete   (completeTopicHandler — content.done only)
 *   3. web:     POST /course/:id/subtopic/complete (completeSubtopic — SubtopicCompletion +
 *                                                  course.progress + content.done sync)
 *   4. Topic-table path: POST /course/:id/topics/create-background (createTopicsForCourse)
 *
 * Run: npx tsx --env-file .env.development.local .e2e-bug034.ts
 */
import { PrismaClient } from "@prisma/client";
import jwt from "jsonwebtoken";

const prisma = new PrismaClient({ log: [] });
const BASE = "http://127.0.0.1:5000/api/v2";
const EMAIL = "e2e-bug033-o9r0lx@learnrithm.test";
const COURSE_IDS: string[] = [];

function lessonsTitles(prefix: string, n: number) {
  return Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`);
}

async function api(method: string, path: string, token: string, body?: any) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* noop */ }
  return { status: res.status, json, text: text.slice(0, 200) };
}

/** Replicates expo progressTracking.calculateOverallProgress fed by GET /course/:id/topics. */
function detailPercent(topics: any[]): number {
  if (!topics.length) return 0;
  let total = 0;
  for (const t of topics) {
    const hasQuiz = t.hasQuiz || false; // API never returns hasQuiz -> false
    let p = 0;
    if (t.lessonCompleted || t.status === "completed") p += 50;
    if (hasQuiz && t.quizRequired !== false) {
      if (t.quizStatus === "passed") p += 50;
    } else if (!hasQuiz) {
      if (t.lessonCompleted || t.status === "completed") p = 100;
    }
    total += p;
  }
  return Math.round(total / topics.length);
}

/** Replicates course-controller.listDashboardCourses progress math. */
function dashboardPercent(course: any, topicTotals: Map<string, number>, topicDone: Map<string, number>, subDone: Map<string, number>): number {
  const topics = topicTotals.get(course.id) ?? 0;
  const selected = course.selectedSubtopics ? String(course.selectedSubtopics).split(",").filter(Boolean).length : 0;
  let totalLessons = 0, completed = 0;
  if (topics > 0) { totalLessons = topics; completed = topicDone.get(course.id) ?? 0; }
  else if (selected > 0) { totalLessons = selected; completed = subDone.get(course.id) ?? 0; }
  if (totalLessons > 0) return Math.min(Math.round((completed / totalLessons) * 100), 100);
  return course.progress; // stale stored field fallback
}

async function snapshot(label: string, token: string, courseId: string, storedProgress: number) {
  const dash = await api("GET", `/course/dashboard?limit=10`, token);
  const mine = (dash.json?.courses ?? []).find((c: any) => c.id === courseId);
  const topicsRes = await api("GET", `/course/${courseId}/topics`, token);
  const topics = topicsRes.json?.topics ?? [];
  const doneCount = topics.filter((t: any) => t.lessonCompleted).length;
  console.log(
    `${label}\n` +
    `   dashboard API progress = ${mine?.progress}%  (totalLessons=${mine?.totalLessons}, completedLessons=${mine?.completedLessons}, stored course.progress=${storedProgress})\n` +
    `   detail  API topics: ${doneCount}/${topics.length} lessonCompleted -> detail screen shows ${detailPercent(topics)}%`
  );
  return { dash: mine?.progress, detail: detailPercent(topics), doneCount, total: topics.length };
}

async function main() {
  // ── test user (reuse bug033 user) ──
  let user = await prisma.user.findUnique({ where: { email: EMAIL } });
  if (!user) {
    user = await prisma.user.create({
      data: { email: EMAIL, name: "E2E-TEST BUG033/034", method: "email", plan: "free", isVerified: true, createdAt: new Date(), lastLogin: new Date() },
    });
  }
  const token = jwt.sign({ user: { id: user.id, email: EMAIL, name: user.name } }, process.env.JWT_SECRET as string, { expiresIn: "1h" });

  // ── course A: 16 lessons, first 6 done — mirrors the reported "38%" ──
  const titles = [...lessonsTitles("Lesson 1.", 8), ...lessonsTitles("Lesson 2.", 8)];
  const content = JSON.stringify({
    sections: [
      { title: "Module 1", subtopics: titles.slice(0, 8).map((t, i) => ({ title: t, theory: `<p>${t}</p>`, objective: `o-${i}`, done: i < 6 })) },
      { title: "Module 2", subtopics: titles.slice(8).map((t) => ({ title: t, theory: `<p>${t}</p>`, done: false })) },
    ],
  });
  const courseA = await prisma.course.create({
    data: {
      title: "E2E-TEST 034 sections course", mainTopic: "Thermodynamics", subtopic: "Entropy",
      content, contentType: "text", difficulty: "beginner", userEmail: EMAIL,
      completed: false, progress: 0,
      selectedSubtopics: titles.join(","),
      createdAt: new Date(), updatedAt: new Date(),
    },
  });
  COURSE_IDS.push(courseA.id);
  console.log(`SEEDED course A: ${courseA.id} (16 lessons, 6 done)`);

  // ── 1. baseline ──
  const s1 = await snapshot("STEP 1 baseline (content.done=6/16, no Topic rows, no SubtopicCompletion):", token, courseA.id, 0);

  // ── 2. mobile write path: POST /topic/:id/complete ──
  const r2 = await api("POST", `/topic/lesson-0-6/complete`, token, { courseId: courseA.id });
  console.log(`\nSTEP 2 mobile path POST /topic/lesson-0-6/complete -> ${r2.status}`);
  const s2 = await snapshot("after mobile completion (content.done=7/16):", token, courseA.id, 0);

  // ── 3. web write path: POST /course/:id/subtopic/complete ──
  const r3 = await api("POST", `/course/${courseA.id}/subtopic/complete`, token, { subtopic: "Lesson 1.8", topics: "theory blob" });
  console.log(`\nSTEP 3 web path POST /course/:id/subtopic/complete (subtopic="Lesson 1.8") -> ${r3.status}`);
  const after3 = await prisma.course.findUnique({ where: { id: courseA.id }, select: { progress: true, completed: true } });
  const s3 = await snapshot("after web completion (content.done=8/16, 1 SubtopicCompletion):", token, courseA.id, Number(after3?.progress ?? 0));

  // ── 4. Topic-table path (what createCourse does for every new course) ──
  const r4 = await api("POST", `/course/${courseA.id}/topics/create-background`, token, {});
  console.log(`\nSTEP 4 POST /course/:id/topics/create-background -> ${r4.status}`);
  const topicCount = await prisma.topic.count({ where: { courseId: courseA.id } });
  const topicDoneCount = await prisma.topic.count({ where: { courseId: courseA.id, lessonCompleted: true } });
  console.log(`   Topic rows now: ${topicCount} total, ${topicDoneCount} lessonCompleted (creation seeds lessonCompleted=done)`);
  const s4 = await snapshot("after Topic rows exist (dashboard switches to Topic path):", token, courseA.id, Number(after3?.progress ?? 0));

  // ── verdict table ──
  console.log("\n=== DIVERGENCE TABLE (dashboard % vs detail %) ===");
  console.log(`baseline            : dashboard=${s1.dash}% detail=${s1.detail}%`);
  console.log(`after mobile write  : dashboard=${s2.dash}% detail=${s2.detail}%`);
  console.log(`after web write     : dashboard=${s3.dash}% detail=${s3.detail}%`);
  console.log(`after Topic rows    : dashboard=${s4.dash}% detail=${s4.detail}%`);

  console.log(`\nCLEANUP IDS: user=${user.id} courseA=${courseA.id}`);
}

main()
  .catch((e) => { console.error("FATAL", e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
