import prisma from './src/config/db/prisma';
(async () => {
  const graded = await prisma.assignment.findMany({
    where: { status: 'graded' },
    orderBy: { createdAt: 'desc' },
    take: 14,
    select: { id: true, title: true, userEmail: true, createdAt: true, dueDate: true },
  });
  console.log(`completed assignments found: ${graded.length}`);
  for (const a of graded) {
    console.log(`  ${String(a.userEmail).padEnd(30)} "${String(a.title).slice(0, 40)}" received ${new Date(a.createdAt as any).toISOString().slice(5, 16)}`);
  }
  await prisma.$disconnect();
  process.exit(0);
})().catch((e) => { console.error('FAILED:', e?.message); process.exit(1); });
