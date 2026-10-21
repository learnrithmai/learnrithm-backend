/**
 * Cleanup: remove ALL data created by the BUG-033/034 verification runs.
 * Matches by the e2e-bug033-*.learnrithm.test email pattern only.
 * Run: npx tsx --env-file .env.development.local .e2e-cleanup.ts
 */
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient({ log: [] });

async function main() {
  const users = await prisma.user.findMany({
    where: { email: { contains: "e2e-bug033-", mode: "insensitive" } },
    select: { id: true, email: true },
  });
  const emails = users.map((u) => u.email);
  console.log(`test users found: ${emails.join(", ") || "none"}`);

  if (emails.length === 0) return;

  const courses = await prisma.course.findMany({
    where: { userEmail: { in: emails } },
    select: { id: true },
  });
  const courseIds = courses.map((c) => c.id);
  console.log(`test courses to delete: ${courseIds.length}`);

  const t1 = await prisma.topic.deleteMany({ where: { courseId: { in: courseIds } } });
  console.log(`Topic rows deleted: ${t1.count}`);

  const t2 = await prisma.subtopicCompletion.deleteMany({ where: { userEmail: { in: emails } } });
  console.log(`SubtopicCompletion rows deleted: ${t2.count}`);

  const t3 = await prisma.course.deleteMany({ where: { userEmail: { in: emails } } });
  console.log(`Courses deleted: ${t3.count}`);

  const t4 = await prisma.user.deleteMany({ where: { email: { in: emails } } });
  console.log(`Users deleted: ${t4.count}`);

  // verify
  const leftUsers = await prisma.user.count({ where: { email: { contains: "e2e-bug033-", mode: "insensitive" } } });
  const leftCourses = await prisma.course.count({ where: { userEmail: { contains: "e2e-bug033-" } } });
  console.log(`VERIFY leftovers: users=${leftUsers} courses=${leftCourses}`);
}

main()
  .catch((e) => { console.error("FATAL", e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
