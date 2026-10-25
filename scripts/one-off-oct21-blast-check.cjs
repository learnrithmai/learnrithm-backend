/* One-off: distribution of AgentPathCourse weekly runs Oct 17–24 (prod, read-only). */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

(async () => {
  const agg = await prisma.$runCommandRaw({
    aggregate: 'AgentPathCourse',
    pipeline: [
      { $match: { lastRunAt: { $gte: new Date('2026-10-17T00:00:00Z'), $lt: new Date('2026-10-25T00:00:00Z') } } },
      { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$lastRunAt' } }, count: { $sum: 1 } } },
      { $sort: { _id: 1 } },
    ],
    cursor: {},
  });
  const rows = (agg.cursor && agg.cursor.firstBatch) || [];
  console.log('lastRunAt per day (Oct 17–24):');
  rows.forEach((r) => console.log(' ', r._id, r.count));

  const total = await prisma.$runCommandRaw({
    aggregate: 'AgentPathCourse',
    pipeline: [{ $count: 'n' }],
    cursor: {},
  });
  console.log('total enrolled path courses:', (total.cursor.firstBatch[0] || {}).n);

  const byStatus = await prisma.$runCommandRaw({
    aggregate: 'AgentPathCourse',
    pipeline: [
      { $group: { _id: '$status', count: { $sum: 1 } } },
    ],
    cursor: {},
  });
  console.log('by status:', JSON.stringify(byStatus.cursor.firstBatch));

  await prisma.$disconnect();
})().catch((e) => {
  console.error('QUERY FAILED:', e.message);
  process.exit(1);
});
