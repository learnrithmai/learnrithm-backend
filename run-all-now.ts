/**
 * One-off FULL cohort run of Professor Jerry — the exact function the
 * 14:00 UTC scheduler calls, triggered manually at Peter's request to test
 * live for all students (notifications approved).
 * Run: cd backend && caffeinate -is npx tsx --env-file .env.development.local run-all-now.ts
 */
import prisma from './src/config/db/prisma';
import { runDailyAssignmentGenerationForCohort } from './src/services/scheduler/dailyAssignmentGenerator';

(async () => {
  const total = await prisma.user.count({ where: { archived: { not: true } } });
  console.log(`\n=== FULL COHORT RUN — ${total} students ===`);
  console.log(`started: ${new Date().toISOString()}\n`);
  const t0 = Date.now();
  const stats = await runDailyAssignmentGenerationForCohort();
  const mins = Math.round((Date.now() - t0) / 60000);
  console.log(`\n=== DONE in ${mins} min ===`);
  console.log(JSON.stringify(stats));
  await prisma.$disconnect();
  process.exit(0);
})().catch((e) => {
  console.error('FULL RUN CRASHED:', e?.message || e);
  process.exit(1);
});
