import prisma from './src/config/db/prisma';
(async () => {
  const a = await prisma.assignment.findFirst({
    where: { userEmail: 'nellymatisp@gmail.com', status: 'graded' },
    select: { id: true, title: true, courseName: true, createdAt: true, dueDate: true, estimatedMinutes: true },
  });
  console.log('ASSIGNMENT:', JSON.stringify(a, null, 1));
  if (a) {
    const grade = await prisma.assignmentGrade.findFirst({ where: { assignmentId: a.id } });
    if (grade) {
      const pct = (Number(grade.score) / Math.max(Number(grade.maxScore), 1)) * 100;
      console.log('RESULT:', JSON.stringify({
        score: Number(grade.score), maxScore: Number(grade.maxScore), percent: pct.toFixed(1) + '%',
        strengths: grade.strengths, whereWentWrong: grade.whereWentWrong,
        aiSuggestion: grade.aiSuggestions?.[0] ?? null, gradedUsing: grade.gradedUsing,
      }, null, 1));
    } else console.log('no AssignmentGrade row');
  }
  await prisma.$disconnect();
  process.exit(0);
})().catch((e) => { console.error('FAILED:', e?.message); process.exit(1); });
