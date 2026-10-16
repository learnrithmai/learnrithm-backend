import prisma from './src/config/db/prisma';
(async () => {
  const rows = await prisma.notifier.findMany({
    where: { notifyType: { in: ['email_bounce_hard', 'email_bounce_soft', 'email_spam_complaint'] } },
    orderBy: { notify: 'desc' },
    take: 10,
    select: { email: true, notifyType: true, notify: true },
  });
  console.log('suppression rows (newest first):');
  for (const r of rows) console.log(`  ${r.email.padEnd(42)} ${r.notifyType.padEnd(20)} ${new Date(r.notify as any).toISOString()}`);
  await prisma.$disconnect();
  process.exit(0);
})().catch((e) => { console.error('FAILED:', e?.message); process.exit(1); });
