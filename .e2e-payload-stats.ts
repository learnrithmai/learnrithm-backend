/**
 * READ-ONLY: worst-case payload analysis for BUG-033.
 * How big is Course.content across the DB, and how many courses does a real
 * user hold? If the legacy GET /course (full-content list) were in play, what
 * would the transfer look like?
 * Run: npx tsx --env-file .env.development.local .e2e-payload-stats.ts
 */
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient({ log: [] });

async function main() {
  // content size distribution via aggregation ($strLenBytes on content)
  const t0 = Date.now();
  const dist: any = await prisma.$runCommandRaw({
    aggregate: "Course",
    pipeline: [
      {
        $group: {
          _id: null,
          count: { $sum: 1 },
          avgContent: { $avg: { $strLenBytes: { $ifNull: ["$content", ""] } } },
          maxContent: { $max: { $strLenBytes: { $ifNull: ["$content", ""] } } },
          totalContent: { $sum: { $strLenBytes: { $ifNull: ["$content", ""] } } },
        },
      },
    ],
    cursor: {},
  });
  const row = dist?.cursor?.firstBatch?.[0];
  console.log(`Course content stats (${Date.now() - t0}ms):`, JSON.stringify(row));

  // top 3 biggest single contents (ids + sizes only, read-only)
  const big: any = await prisma.$runCommandRaw({
    aggregate: "Course",
    pipeline: [
      { $project: { title: 1, userEmail: 1, size: { $strLenBytes: { $ifNull: ["$content", ""] } } } },
      { $sort: { size: -1 } },
      { $limit: 3 },
    ],
    cursor: {},
  });
  console.log("BIGGEST CONTENTS:", JSON.stringify(big?.cursor?.firstBatch));

  // users with the most courses
  const perUser: any = await prisma.$runCommandRaw({
    aggregate: "Course",
    pipeline: [
      { $group: { _id: "$userEmail", n: { $sum: 1 }, bytes: { $sum: { $strLenBytes: { $ifNull: ["$content", ""] } } } } },
      { $sort: { n: -1 } },
      { $limit: 3 },
    ],
    cursor: {},
  });
  console.log("MOST COURSES PER USER:", JSON.stringify(perUser?.cursor?.firstBatch));

  // quiz results: biggest questions payload (progress endpoint returns ALL rows, no select)
  const quiz: any = await prisma.$runCommandRaw({
    aggregate: "QuizResult",
    pipeline: [
      {
        $group: {
          _id: null,
          count: { $sum: 1 },
          avgDoc: { $avg: { $strLenBytes: { $ifNull: ["$topic", ""] } } },
          maxDoc: { $max: { $strLenBytes: { $toString: { $ifNull: ["$questions", {}] } } } },
        },
      },
    ],
    cursor: {},
  });
  console.log("QuizResult stats:", JSON.stringify(quiz?.cursor?.firstBatch));

  const perUserQuiz: any = await prisma.$runCommandRaw({
    aggregate: "QuizResult",
    pipeline: [
      { $group: { _id: "$userId", n: { $sum: 1 }, bytes: { $sum: { $strLenBytes: "$$ROOT" } } } },
      { $sort: { n: -1 } },
      { $limit: 3 },
    ],
    cursor: {},
  });
  console.log("MOST QUIZ RESULTS PER USER:", JSON.stringify(perUserQuiz?.cursor?.firstBatch));
}

main()
  .catch((e) => { console.error("FATAL", e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
