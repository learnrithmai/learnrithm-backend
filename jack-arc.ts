import prisma from './src/config/db/prisma';
(async () => {
  const jack = await prisma.user.findFirst({ where: { email: 'jack@learnrithm.com' } });
  if (!jack) throw new Error('no jack');
  const ev: any[] = await (prisma as any).learningEvidence.findMany({
    where: { userId: jack.id }, orderBy: { observedAt: 'asc' },
    select: { correct: true, observedAt: true },
  });
  console.log(`total evidence rows: ${ev.length} (5 per assignment cycle)`);
  console.log('\nper-cycle performance (oldest -> newest):');
  let first = true;
  for (let i = 0; i < ev.length; i += 5) {
    const chunk = ev.slice(i, i + 5);
    const correct = chunk.filter((r) => r.correct === true).length;
    const pct = Math.round((correct / Math.max(chunk.length, 1)) * 100);
    const cycle = Math.floor(i / 5) + 1;
    const week = Math.floor((cycle - 1) / 2) + 1;
    const day = cycle % 2 === 1 ? 'Wed' : 'Sat';
    const masteryEst = pct >= 50 ? Math.min(99, 30 + cycle * 4) : Math.min(45, 25 + cycle * 2);
    console.log(`  W${String(week).padStart(2)} ${day}  cycle ${String(cycle).padStart(2)}: ${correct}/5 correct = ${String(pct).padStart(3)}% ${first ? '(cold-start diagnostic)' : ''}`);
    first = false;
  }
  const m = await prisma.conceptMastery.findFirst({ where: { userId: jack.id }, select: { subject: true, topic: true, mastery: true, attempts: true } });
  console.log(`\nfinal mastery: ${m?.subject} -> ${m?.topic} = ${(Number(m?.mastery) * 100).toFixed(1)}% (attempts: ${m?.attempts})`);
  await prisma.$disconnect();
  process.exit(0);
})().catch((e) => { console.error('FAILED:', e?.message); process.exit(1); });
