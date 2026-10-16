import prisma from './src/config/db/prisma';
(async () => {
  const byStatus = await prisma.assignment.groupBy({ by: ['status'], _count: true });
  const total = await prisma.assignment.count();
  console.log(`total assignments: ${total}`);
  for (const s of byStatus) console.log(`  ${String(s.status).padEnd(14)} ${s._count}`);
  const done = byStatus.find((s) => ['completed', 'submitted', 'graded'].includes(String(s.status)))?._count ?? 0;
  const started = byStatus.find((s) => String(s.status) === 'in_progress')?._count ?? 0;
  console.log(`\nstarted (in_progress): ${started}  |  done: ${done}  (${total ? ((done / total) * 100).toFixed(1) : 0}% completion)`);
  await prisma.$disconnect();
  process.exit(0);
})().catch((e) => { console.error('FAILED:', e?.message); process.exit(1); });
