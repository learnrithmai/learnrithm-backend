/**
 * BUG-034 supplement: verify the Topic-table branch of dashboard math.
 * Creates the same Topic rows createTopicsForCourse would create for course A
 * (lessonCompleted mirroring content.done at CREATION time = 6/16), then
 * re-reads the dashboard. Expectation: dashboard switches to Topic path and
 * freezes at 38% even as content.done advances further (44% -> detail).
 * Run: npx tsx --env-file .env.development.local .e2e-bug034-topic-branch.ts
 */
import { PrismaClient } from "@prisma/client";
import jwt from "jsonwebtoken";

const prisma = new PrismaClient({ log: [] });
const BASE = "http://127.0.0.1:5000/api/v2";
const EMAIL = "e2e-bug033-o9r0lx@learnrithm.test";
const COURSE_A = "6ad54c53aee46cbaf0967b7a";

async function main() {
  const user = await prisma.user.findUnique({ where: { email: EMAIL } });
  if (!user) throw new Error("test user missing");
  const token = jwt.sign({ user: { id: user.id, email: EMAIL } }, process.env.JWT_SECRET as string, { expiresIn: "1h" });

  const existing = await prisma.topic.count({ where: { courseId: COURSE_A } });
  if (existing > 0) throw new Error("Topic rows already exist — rerun out of order?");

  const titles = [...Array.from({ length: 8 }, (_, i) => `Lesson 1.${i + 1}`), ...Array.from({ length: 8 }, (_, i) => `Lesson 2.${i + 1}`)];
  // mirror createTopicsForCourse: lessonCompleted = content.done AT CREATION (first 6)
  await prisma.topic.createMany({
    data: titles.map((t, i) => ({
      courseId: COURSE_A, title: t, moduleIndex: i < 8 ? 0 : 1, lessonIndex: i % 8,
      theory: `<p>${t}</p>`, youtubeVideoId: "", image: "", order: i,
      lessonCompleted: i < 6, createdAt: new Date(), updatedAt: new Date(),
      quizGenerated: false, quizRequired: false, quizStatus: "",
    })) as any,
  });
  console.log(`Created ${titles.length} Topic rows (6 lessonCompleted, matching creation-time content.done)`);

  const dash = await fetch(`${BASE}/course/dashboard?limit=10`, { headers: { Authorization: `Bearer ${token}` } });
  const dj: any = await dash.json();
  const mine = (dj.courses ?? []).find((c: any) => c.id === COURSE_A);
  const topicsRes = await fetch(`${BASE}/course/${COURSE_A}/topics`, { headers: { Authorization: `Bearer ${token}` } });
  const tj: any = await topicsRes.json();
  const done = (tj.topics ?? []).filter((t: any) => t.lessonCompleted).length;
  console.log(`dashboard now: progress=${mine?.progress}% totalLessons=${mine?.totalLessons} completedLessons=${mine?.completedLessons} (Topic path)`);
  console.log(`detail now:    ${done}/${tj.topics.length} done -> ${Math.round((done / tj.topics.length) * 100)}% (content path; 8 done after steps 2-3)`);
  console.log(`NOTE: dashboard reads Topic.lessonCompleted (frozen at creation snapshot), detail reads live content.done.`);
}

main()
  .catch((e) => { console.error("FATAL", e); process.exitCode = 1; })
  .finally(() => () => {});
