/**
 * Local demo of one Professor Jerry cron tick (the exact function the
 * 14:00 UTC scheduler calls), scoped to a single user so the demo doesn't
 * write assignments for the whole base at 1am.
 * Run: cd backend && npx tsx --env-file .env.development.local cron-tick-demo.ts
 */
import prisma from './src/config/db/prisma';
import { runForUsers } from './src/services/scheduler/dailyAssignmentGenerator';

const PETER = '68b2ee6025b4cfea881ec1a3';

(async () => {
  // Show the cron's clock math the same way the scheduler is configured:
  console.log('cron: "0 14 * * *" @ Etc/UTC  →  14:00 UTC =', new Intl.DateTimeFormat('en-NG', {
    timeZone: 'Africa/Lagos', hour: 'numeric', minute: '2-digit', hour12: true,
  }).format(new Date(Date.UTC(2026, 9, 10, 14, 0))), 'WAT (Africa/Lagos has no DST)');

  console.log('\n— simulating one cron tick for 1 user —');
  const t0 = Date.now();
  const stats = await runForUsers([PETER]);
  console.log(`tick stats (${Math.round((Date.now() - t0) / 1000)}s):`, stats);

  const latest = await prisma.assignment.findFirst({
    where: { userId: PETER },
    orderBy: { createdAt: 'desc' },
    select: { id: true, title: true, status: true, dueDate: true, createdAt: true },
  });
  console.log('latest assignment row:', JSON.stringify(latest, null, 1));
  await prisma.$disconnect();
  process.exit(0);
})();
