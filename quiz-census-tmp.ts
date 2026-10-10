import prisma from './src/config/db/prisma';
(async () => {
  const qr = await prisma.quizResult.count();
  const qrUsers = await prisma.quizResult.groupBy({ by: ['userId'] });
  console.log('historical QuizResult rows:', qr);
  console.log('distinct students with quiz history:', qrUsers.length);
  await prisma.$disconnect();
  process.exit(0);
})().catch((e) => { console.error('FAILED:', e?.message || e); process.exit(1); });
