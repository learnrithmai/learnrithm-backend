/**
 * E2E SIMULATION — Stage 1: brand-new user + engine run.
 * Creates jack@learnrithm.com with ZERO history (no mastery, no quizzes, no
 * courses, no timezone — like most real signups), then runs the SAME function
 * Wednesday's 3pm WAT cron calls.
 */
import prisma from './src/config/db/prisma';
import { runForUsers } from './src/services/scheduler/dailyAssignmentGenerator';

const EMAIL = 'jack@learnrithm.com';

(async () => {
  // Clean slate: remove any previous simulation leftovers
  const old = await prisma.user.findFirst({ where: { email: EMAIL } });
  if (old) {
    await prisma.assignment.deleteMany({ where: { userId: old.id } });
    await prisma.conceptMastery.deleteMany({ where: { userId: old.id } });
    await prisma.notifier.deleteMany({ where: { email: EMAIL } });
    await prisma.user.delete({ where: { id: old.id } });
    console.log(`[cleanup] removed previous jack simulation (${old.id})`);
  }

  const jack = await prisma.user.create({
    data: {
      email: EMAIL,
      name: 'Jack',
      isVerified: true,
      lastLogin: new Date(),
      method: 'normal',
      plan: 'free',
      country: 'Nigeria',
      createdAt: new Date(),
    },
  });
  console.log(`[signup] brand-new user created: jack@learnrithm.com (${jack.id}) | country: Nigeria | timezone: none | mastery: 0 rows | quizzes: 0 | courses: 0`);

  const masteryBefore = await prisma.conceptMastery.count({ where: { userId: jack.id } });
  console.log(`[pre-engine] ConceptMastery rows: ${masteryBefore} (true cold start)\n`);

  console.log('=== ENGINE RUN (same code path as Wed/Sat 3pm WAT cron) ===');
  const stats = await runForUsers([jack.id]);
  console.log('=== ENGINE RESULT:', JSON.stringify(stats), '===\n');

  const a = await prisma.assignment.findFirst({
    where: { userId: jack.id },
    orderBy: { createdAt: 'desc' },
    select: { id: true, title: true, sourceType: true, reason: true, strategy: true, difficulty: true, estimatedMinutes: true, status: true, dueDate: true, courseName: true },
  });
  console.log('ASSIGNMENT CREATED:', JSON.stringify(a, null, 1));
  await prisma.$disconnect();
  process.exit(0);
})().catch((e) => { console.error('STAGE1 FAILED:', e?.message); process.exit(1); });
