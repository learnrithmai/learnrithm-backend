/**
 * BUG-034 fix verification — Topic-branch fallback + stale-Topic un-freeze +
 * metadata hardening + already-completed path.
 * Run: npx tsx --env-file .env.development.local .e2e-bug034-topic-sync-verify.ts
 */
import { PrismaClient } from "@prisma/client";
import jwt from "jsonwebtoken";

const prisma = new PrismaClient({ log: [] });
const BASE = "http://127.0.0.1:5000/api/v2";
const EMAIL = "e2e-bug033-o9r0lx@learnrithm.test";
const CREATED_COURSE_IDS: string[] = [];

async function api(method: string, path: string, token: string, body?: any) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* noop */ }
  return { status: res.status, json, text: text.slice(0, 300) };
}

async function main() {
  const user = await prisma.user.findUnique({ where: { email: EMAIL } });
  if (!user) throw new Error("test user missing — run .e2e-bug034.ts first");
  const token = jwt.sign({ user: { id: user.id, email: EMAIL, name: user.name } }, process.env.JWT_SECRET as string, { expiresIn: "1h" });

  // ── A. stale-Topic un-freeze: Topic rows seeded at "creation" (2 done) while
  //      content has 0 done; a mobile completion must re-sync ALL rows. ──
  const titles = ["Sync A.1", "Sync A.2", "Sync A.3", "Sync A.4"];
  const courseA = await prisma.course.create({
    data: {
      title: "E2E-TEST 034 topic-sync", mainTopic: "SyncTest", subtopic: "Sync",
      content: JSON.stringify({ sections: [{ title: "M1", subtopics: titles.map((t) => ({ title: t, theory: "<p>x</p>", done: false })) }] }),
      contentType: "text", difficulty: "beginner", userEmail: EMAIL,
      completed: false, progress: 0, selectedSubtopics: titles.join(","),
      createdAt: new Date(), updatedAt: new Date(),
    },
  });
  CREATED_COURSE_IDS.push(courseA.id);
  await prisma.topic.createMany({
    data: titles.map((t, i) => ({
      courseId: courseA.id, title: t, moduleIndex: 0, lessonIndex: i,
      theory: "<p>x</p>", youtubeVideoId: "", image: "", order: i,
      lessonCompleted: i < 2, createdAt: new Date(), updatedAt: new Date(),
      quizGenerated: false, quizRequired: false, quizStatus: "",
    })) as any,
  });
  const before = await prisma.topic.count({ where: { courseId: courseA.id, lessonCompleted: true } });
  const rA = await api("POST", `/topic/lesson-0-3/complete`, token, { courseId: courseA.id });
  const after = await prisma.topic.count({ where: { courseId: courseA.id, lessonCompleted: true } });
  const dashA = await api("GET", `/course/dashboard?limit=50`, token);
  const mineA = (dashA.json?.courses ?? []).find((c: any) => c.id === courseA.id);
  console.log(`A. stale-Topic un-freeze (mobile completes lesson 4 of 4):`);
  console.log(`   POST /topic/lesson-0-3/complete -> ${rA.status}`);
  console.log(`   Topic rows lessonCompleted: before=${before} (stale seed) -> after=${after} (expect 1)`);
  console.log(`   dashboard: progress=${mineA?.progress}% totalLessons=${mineA?.totalLessons} completedLessons=${mineA?.completedLessons} (expect 25%, content-first)`);
  const subRowsA = await prisma.subtopicCompletion.count({ where: { courseId: courseA.id, userEmail: EMAIL, completed: true } });
  const courseAAfter = await prisma.course.findUnique({ where: { id: courseA.id }, select: { progress: true } });
  console.log(`   SubtopicCompletion rows=${subRowsA} (expect 1), stored course.progress=${courseAAfter?.progress} (expect 25)`);

  // ── B. Topic-branch fallback: content NOT parseable into lessons ──
  const courseB = await prisma.course.create({
    data: {
      title: "E2E-TEST 034 topic-fallback", mainTopic: "SyncTest", subtopic: "Fallback",
      content: "not-json-content", contentType: "text", difficulty: "beginner", userEmail: EMAIL,
      completed: false, progress: 0, selectedSubtopics: "a,b,c,d",
      createdAt: new Date(), updatedAt: new Date(),
    },
  });
  CREATED_COURSE_IDS.push(courseB.id);
  const bTitles = ["Fallback 1", "Fallback 2", "Fallback 3", "Fallback 4"];
  await prisma.topic.createMany({
    data: bTitles.map((t, i) => ({
      courseId: courseB.id, title: t, moduleIndex: 0, lessonIndex: i,
      theory: "", youtubeVideoId: "", image: "", order: i,
      lessonCompleted: i < 2, createdAt: new Date(), updatedAt: new Date(),
      quizGenerated: false, quizRequired: false, quizStatus: "",
    })) as any,
  });
  const dashB = await api("GET", `/course/dashboard?limit=50`, token);
  const mineB = (dashB.json?.courses ?? []).find((c: any) => c.id === courseB.id);
  console.log(`\nB. Topic-branch fallback (content unparseable, 4 Topic rows / 2 done):`);
  console.log(`   dashboard: progress=${mineB?.progress}% totalLessons=${mineB?.totalLessons} completedLessons=${mineB?.completedLessons} (expect 50% via Topic branch)`);

  // ── C. metadata hardening: unknown key -> 400; clean metadata -> 201 ──
  const rBad = await api("POST", `/course`, token, {
    title: "E2E-TEST 034 metadata bad", content: JSON.stringify({ sections: [] }), mainTopic: "SyncTest",
    subtopic: "Meta", metadata: { courseName: "ok", totallyBogusKey: 1, anotherOne: true },
  });
  console.log(`\nC. metadata hardening:`);
  console.log(`   POST /course with unknown metadata keys -> ${rBad.status} (expect 400): ${rBad.json?.message?.slice(0, 120)}`);
  const rGood = await api("POST", `/course`, token, {
    title: "E2E-TEST 034 metadata good", content: JSON.stringify({ sections: [{ title: "M", subtopics: [{ title: "Meta lesson", theory: "t" }] }] }),
    mainTopic: "Synctest", subtopic: "Meta", metadata: { courseName: "ok", focusAreas: ["a"], topicsCreated: 3 },
  });
  console.log(`   POST /course with clean metadata -> ${rGood.status} (expect 200/201)`);
  if (rGood.json?.course?.id) CREATED_COURSE_IDS.push(rGood.json.course.id);
  const rNoMeta = await api("POST", `/course`, token, {
    title: "E2E-TEST 034 metadata none", content: JSON.stringify({ sections: [{ title: "M", subtopics: [{ title: "Meta lesson 2", theory: "t" }] }] }),
    mainTopic: "Synctest", subtopic: "Meta2",
  });
  console.log(`   POST /course with NO metadata -> ${rNoMeta.status} (expect 200/201)`);
  if (rNoMeta.json?.course?.id) CREATED_COURSE_IDS.push(rNoMeta.json.course.id);

  // ── D. already-completed early return on the web path ──
  const rAgain = await api("POST", `/course/${courseA.id}/subtopic/complete`, token, { subtopic: "Sync A.4", topics: "x" });
  console.log(`\nD. repeat web completion of an already-completed lesson:`);
  console.log(`   -> ${rAgain.status} message="${rAgain.json?.message}" (expect "Subtopic already completed")`);
  const rFirst = await api("POST", `/course/${courseA.id}/subtopic/complete`, token, { subtopic: "Sync A.3", topics: "x" });
  console.log(`   first web completion of a fresh lesson -> ${rFirst.status} message="${rFirst.json?.message}" (expect "Subtopic completed")`);
  const subRowsD = await prisma.subtopicCompletion.count({ where: { courseId: courseA.id, userEmail: EMAIL, completed: true } });
  const topicD = await prisma.topic.count({ where: { courseId: courseA.id, lessonCompleted: true } });
  console.log(`   rows now=${subRowsD} (expect 2), Topic done=${topicD} (expect 2)`);
  const dashD = await api("GET", `/course/dashboard?limit=50`, token);
  const mineD = (dashD.json?.courses ?? []).find((c: any) => c.id === courseA.id);
  console.log(`   dashboard now: ${mineD?.progress}% (expect 50) — content 2/4 done`);

  console.log(`\nCLEANUP IDS: ${CREATED_COURSE_IDS.join(" ")}`);
}

main()
  .catch((e) => { console.error("FATAL", e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
