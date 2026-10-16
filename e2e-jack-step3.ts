/** E2E SIMULATION — Stage 3: clean re-run on fixed code + graduation proof. */
import prisma from './src/config/db/prisma';
import { runForUsers } from './src/services/scheduler/dailyAssignmentGenerator';
import { gradeQuestionAssignment } from './src/services/assignment/questionGradingService';
import { selectPlan } from './src/services/mastery/adaptivePlanner';

const EMAIL = 'jack@learnrithm.com';

(async () => {
  const jack = await prisma.user.findFirst({ where: { email: EMAIL } });
  if (!jack) throw new Error('jack not found');

  // Wipe stage-1/2 artifacts (keep the user) so we simulate fresh on fixed code
  const jIds = (await prisma.assignment.findMany({ where: { userId: jack.id }, select: { id: true } })).map((x) => x.id);
  await prisma.assignmentGrade.deleteMany({ where: { assignmentId: { in: jIds } } } as any);
  await prisma.assignmentSubmission.deleteMany({ where: { assignmentId: { in: jIds } } } as any);
  await prisma.assignmentQuestion.deleteMany({ where: { assignmentId: { in: (await prisma.assignment.findMany({ where: { userId: jack.id }, select: { id: true } })).map((a) => a.id) } } });
  await prisma.assignment.deleteMany({ where: { userId: jack.id } });
  await prisma.conceptMastery.deleteMany({ where: { userId: jack.id } });
  await prisma.learningEvidence?.deleteMany?.({ where: { userId: jack.id } } as any).catch(() => {});
  console.log('[cleanup] jack wiped back to true cold start\n');

  console.log('=== 1) ENGINE RUN (Wed/Sat cron path) ===');
  const s1 = await runForUsers([jack.id]);
  console.log(`engine: ${JSON.stringify(s1)}`);
  const a = await prisma.assignment.findFirst({ where: { userId: jack.id }, orderBy: { createdAt: 'desc' } });
  console.log(`assignment: "${a?.title}" [${a?.sourceType}/${a?.reason}]\n`);

  console.log('=== 2) JACK ANSWERS (2 of 5 correct — struggling student) ===');
  const questions = await prisma.assignmentQuestion.findMany({ where: { assignmentId: a!.id }, orderBy: { order: 'asc' } });
  const answers = questions.map((q, i) => ({ questionId: String(q.id), answer: i < 2 ? String(q.correctAnswer ?? '') : 'no idea' }));
  const submission = await prisma.assignmentSubmission.create({
    data: { assignmentId: a!.id, userId: jack.id, userEmail: jack.email, submissionType: 'mixed', status: 'submitted', submittedAt: new Date(), gradedAt: new Date(), answers: answers as any },
  });
  await gradeQuestionAssignment({
    assignmentId: a!.id, submissionId: submission.id, assignment: { id: a!.id, userId: jack.id },
    assignmentTitle: a!.title, userEmail: jack.email, userName: jack.name, topic: a!.courseName || a!.title,
    questions: questions.map((q) => ({ id: String(q.id), conceptIds: (q as any).conceptIds ?? [], points: Number(q.points) || 1, correctAnswer: q.correctAnswer ?? null, acceptableAnswers: (q as any).acceptableAnswers ?? [], difficulty: (q as any).difficulty ?? null })),
    answers,
  });
  const mastery = await prisma.conceptMastery.findMany({ where: { userId: jack.id }, select: { subject: true, topic: true, mastery: true, attempts: true } });
  console.log(`mastery after grading: ${JSON.stringify(mastery)}\n`);

  console.log('=== 3) GRADUATION CHECK — run the planner again ===');
  const nextPlan = await selectPlan(jack.id);
  console.log(`next plan: ${JSON.stringify({ sourceType: nextPlan?.sourceType, reason: nextPlan?.reason, subject: nextPlan?.subject, topic: nextPlan?.topic, conceptId: nextPlan?.conceptId }, null, 1)}`);
  await prisma.$disconnect();
  process.exit(0);
})().catch((e) => { console.error('STAGE3 FAILED:', e?.message); process.exit(1); });
