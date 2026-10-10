import prisma from './src/config/db/prisma';
(async () => {
  const startOfDay = new Date(); startOfDay.setUTCHours(0, 0, 0, 0);
  const today = await prisma.assignment.count({ where: { createdAt: { gte: startOfDay } } });
  const last10 = await prisma.assignment.count({ where: { createdAt: { gte: new Date(Date.now() - 10 * 60_000) } } });
  const latest = await prisma.assignment.findMany({
    orderBy: { createdAt: 'desc' }, take: 5,
    select: { title: true, sourceType: true, reason: true, status: true, createdAt: true, userEmail: true },
  });
  console.log(`assignments created today (UTC): ${today}  |  last 10 min: ${last10}`);
  console.log(JSON.stringify(latest.map(a => ({ t: a.title, src: a.sourceType, why: a.reason, at: a.createdAt })), null, 1));
  await prisma.$disconnect();
  process.exit(0);
})().catch((e) => { console.error('FAILED:', e?.message); process.exit(1); });
