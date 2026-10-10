/** Census: how much mastery fuel exists for Professor Jerry? */
import prisma from './src/config/db/prisma';

(async () => {
  const rows = await prisma.conceptMastery.count();
  const users = await prisma.conceptMastery.groupBy({ by: ['userId'] });
  const students = await prisma.user.count({ where: { archived: { not: true } } });
  const withMastery = users.length;
  console.log(`non-archived students: ${students}`);
  console.log(`ConceptMastery rows:   ${rows}`);
  console.log(`students WITH mastery: ${withMastery}  (${((withMastery / students) * 100).toFixed(1)}%)`);
  console.log(`students WITHOUT:      ${students - withMastery}`);
  await prisma.$disconnect();
  process.exit(0);
})().catch((e) => { console.error('CENSUS FAILED:', e?.message || e); process.exit(1); });
