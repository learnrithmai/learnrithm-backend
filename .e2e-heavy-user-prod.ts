/**
 * READ-ONLY: time prod dashboard endpoints for the heaviest REAL user
 * (most courses). No writes. Run: npx tsx --env-file .env.development.local .e2e-heavy-user-prod.ts
 */
import { PrismaClient } from "@prisma/client";
import jwt from "jsonwebtoken";

const prisma = new PrismaClient({ log: [] });
const BASE = "https://backend.learnrithm.com/api/v2";

async function timedFetch(label: string, path: string, token: string, runs = 2) {
  const times: number[] = [];
  let bytes = 0;
  let status = 0;
  for (let i = 0; i < runs; i++) {
    const t0 = Date.now();
    const res = await fetch(`${BASE}${path}`, {
      headers: { Authorization: `Bearer ${token}`, "User-Agent": "Learnrithm/1.0" },
    });
    status = res.status;
    const buf = await res.arrayBuffer();
    bytes = buf.byteLength;
    times.push(Date.now() - t0);
  }
  console.log(`${label} ${path} -> status=${status} times=${times.join(",")}ms bytes=${bytes}`);
}

async function main() {
  // QuizResult per-user counts
  const quiz: any = await prisma.$runCommandRaw({
    aggregate: "QuizResult",
    pipeline: [
      { $group: { _id: "$userId", n: { $sum: 1 } } },
      { $sort: { n: -1 } },
      { $limit: 3 },
    ],
    cursor: {},
  });
  console.log("MOST QUIZ RESULTS PER USER:", JSON.stringify(quiz?.cursor?.firstBatch));

  // Heaviest course user
  const email = "peter@learnrithm.com";
  const user = await prisma.user.findUnique({ where: { email }, select: { id: true, email: true } });
  if (!user) throw new Error("heavy user not found");
  const token = jwt.sign({ user: { id: user.id, email } }, process.env.JWT_SECRET as string, { expiresIn: "1h" });

  const nCourses = await prisma.course.count({ where: { userEmail: email } });
  const nQuiz = await prisma.quizResult.count({ where: { userId: user.id } });
  console.log(`heavy user ${email}: courses=${nCourses} quizResults=${nQuiz}`);

  await timedFetch("HEAVY course/dashboard", `/course/dashboard?limit=10`, token);
  await timedFetch("HEAVY progress", `/progress/progress`, token);
  await timedFetch("HEAVY quiz/dashboard", `/quiz/dashboard?limit=10`, token);
  // legacy full list (still used by /courses screen in older builds)
  await timedFetch("HEAVY legacy GET /course", `/course`, token, 1);
}

main()
  .catch((e) => { console.error("FATAL", e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
