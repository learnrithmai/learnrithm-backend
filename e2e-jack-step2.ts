/**
 * E2E SIMULATION — Stage 2: Jack answers his assignment like a real student
 * (7 of 10 correct, 3 wrong) and the REAL deterministic grader runs — same
 * function the app's submit endpoint calls.
 */
import prisma from './src/config/db/prisma';
import { gradeQuestionAssignment } from './src/services/assignment/questionGradingService';

const EMAIL = 'jack@learnrithm.com';

(async () => {
  const jack = await prisma.user.findFirst({ where: { email: EMAIL } });
  if (!jack) throw new Error('jack not found');
  const assignment = await prisma.assignment.findFirst({ where: { userId: jack.id }, orderBy: { createdAt: 'desc' } });
  if (!assignment) throw new Error('no assignment for jack');
  const questions = await prisma.assignmentQuestion.findMany({ where: { assignmentId: assignment.id }, orderBy: { order: 'asc' } });
  console.log(`[student] opening "${assignment.title}" — ${questions.length} questions`);

  // Realistic student: answers the first 7 correctly, rushes the last 3
  const answers = questions.map((q, i) => ({
    questionId: String(q.id),
    answer: i < questions.length - 3 ? String(q.correctAnswer ?? '') : 'uhh is it B?',
  }));

  const submission = await prisma.assignmentSubmission.create({
    data: {
      assignmentId: assignment.id,
      userId: jack.id,
      userEmail: jack.email,
      submissionType: 'mixed',
      status: 'submitted',
      submittedAt: new Date(),
      gradedAt: new Date(),
      answers: answers as any,
    },
  });
  console.log(`[student] submitted ${answers.length} answers (submission ${submission.id})\n`);

  console.log('=== GRADER RUN (same code path as the app submit endpoint) ===');
  await gradeQuestionAssignment({
    assignmentId: assignment.id,
    submissionId: submission.id,
    assignment: { id: assignment.id, userId: jack.id },
    assignmentTitle: assignment.title,
    userEmail: jack.email,
    userName: jack.name,
    topic: assignment.courseName || assignment.title,
    questions: questions.map((q) => ({ id: String(q.id), conceptIds: (q as any).conceptIds ?? [], points: Number(q.points) || 1, correctAnswer: q.correctAnswer ?? null, acceptableAnswers: (q as any).acceptableAnswers ?? [], difficulty: (q as any).difficulty ?? null })),
    answers,
  });
  console.log('=== GRADER DONE ===\n');

  const updated = await prisma.assignment.findUnique({ where: { id: assignment.id }, select: { status: true } });
  const grade = await prisma.assignmentGrade.findFirst({ where: { assignmentId: assignment.id } });
  console.log('ASSIGNMENT STATUS:', updated?.status);
  console.log('GRADE ROW:', JSON.stringify({
    score: Number(grade?.score ?? 0), maxScore: Number(grade?.maxScore ?? 0),
    detailedFeedback: grade?.detailedFeedback,
    strengths: grade?.strengths, whereWentWrong: grade?.whereWentWrong,
    improvements: grade?.improvements, aiSuggestions: grade?.aiSuggestions,
  }, null, 1));

  const mastery = await prisma.conceptMastery.findMany({ where: { userId: jack.id }, select: { subject: true, topic: true, mastery: true, attempts: true } });
  const evidence = await prisma.learningEvidence?.count ? await (prisma as any).learningEvidence.count({ where: { userId: jack.id } }) : 'n/a';
  console.log('\nMASTERY AFTER GRADING (graduation fuel):', JSON.stringify(mastery, null, 1));
  console.log('evidence ledger rows:', evidence);
  await prisma.$disconnect();
  process.exit(0);
})().catch((e) => { console.error('STAGE2 FAILED:', e?.message); process.exit(1); });
