/**
 * E2E SIMULATION — 2 months of the Wed/Sat cadence for Jack (16 sends).
 * Jack's skill improves over the weeks; we watch the engine's tier, reason,
 * topic, score and mastery evolve. Assignment artifacts are deleted after each
 * cycle (mastery + evidence are kept — that's Jack's memory), so the daily
 * idempotency check lets the next "send" generate.
 */
import prisma from './src/config/db/prisma';
import { runForUsers } from './src/services/scheduler/dailyAssignmentGenerator';
import { gradeQuestionAssignment } from './src/services/assignment/questionGradingService';

const EMAIL = 'jack@learnrithm.com';
const SCORES = [30, 40, 45, 50, 55, 60, 60, 65, 70, 70, 75, 80, 80, 85, 90, 90]; // 16 sends, improving student
const DAYS = ['Wed', 'Sat'];

async function wipeAssignmentArtifacts(userId: string) {
  const ids = (await prisma.assignment.findMany({ where: { userId }, select: { id: true } })).map((x) => x.id);
  if (!ids.length) return;
  await prisma.assignmentGrade.deleteMany({ where: { assignmentId: { in: ids } } } as any);
  await prisma.assignmentSubmission.deleteMany({ where: { assignmentId: { in: ids } } } as any);
  await prisma.assignmentQuestion.deleteMany({ where: { assignmentId: { in: ids } } });
  await prisma.assignment.deleteMany({ where: { id: { in: ids } } });
}

(async () => {
  const jack = await prisma.user.findFirst({ where: { email: EMAIL } });
  if (!jack) throw new Error('jack not found');

  console.log('=== 2-MONTH SIMULATION — Jack, Nigeria, Wed/Sat 3pm WAT cadence ===\n');
  console.log('cycle | tier/reason                     | topic                        | score | mastery after');
  console.log('------+---------------------------------+------------------------------+-------+--------------');

  for (let i = 0; i < SCORES.length; i++) {
    const week = Math.floor(i / 2) + 1;
    const day = DAYS[i % 2];
    const targetPct = SCORES[i];
    try {
      // 1) the engine's send
      await runForUsers([jack.id]);
      const a = await prisma.assignment.findFirst({
        where: { userId: jack.id }, orderBy: { createdAt: 'desc' },
        select: { id: true, title: true, sourceType: true, reason: true, courseName: true },
      });
      // 2) Jack answers with his current skill
      const questions = await prisma.assignmentQuestion.findMany({ where: { assignmentId: a!.id }, orderBy: { order: 'asc' } });
      const nCorrect = Math.max(1, Math.round((questions.length * targetPct) / 100));
      const wrongIdx = new Set(questions.slice(nCorrect).map((q) => String(q.id)));
      const answers = questions.map((q) => ({ questionId: String(q.id), answer: wrongIdx.has(String(q.id)) ? 'still learning this one' : String(q.correctAnswer ?? '') }));
      const submission = await prisma.assignmentSubmission.create({
        data: { assignmentId: a!.id, userId: jack.id, userEmail: jack.email, submissionType: 'mixed', status: 'submitted', submittedAt: new Date(), gradedAt: new Date(), answers: answers as any },
      });
      // 3) grade (real grader)
      await gradeQuestionAssignment({
        assignmentId: a!.id, submissionId: submission.id, assignment: { id: a!.id, userId: jack.id },
        assignmentTitle: a!.title, userEmail: jack.email, userName: jack.name, topic: a!.courseName || a!.title,
        questions: questions.map((q) => ({ id: String(q.id), conceptIds: (q as any).conceptIds ?? [], points: Number(q.points) || 1, correctAnswer: q.correctAnswer ?? null, acceptableAnswers: (q as any).acceptableAnswers ?? [], difficulty: (q as any).difficulty ?? null })),
        answers,
      });
      const m = await prisma.conceptMastery.findFirst({ where: { userId: jack.id }, orderBy: { updatedAt: 'desc' }, select: { mastery: true } });
      const mAfter = m ? (Number(m.mastery) * 100).toFixed(0) + '%' : 'n/a';
      console.log(`W${String(week).padStart(2)} ${day} | ${(a!.sourceType + '/' + a!.reason).padEnd(31)} | ${(a!.topic || '').slice(0, 28).padEnd(28)} | ${String(targetPct).padStart(3)}% | ${mAfter}`);

      // 4) archive the cycle (mastery+evidence are Jack's memory; artifacts go)
      await wipeAssignmentArtifacts(jack.id);
    } catch (err) {
      console.log(`W${week} ${day} | CYCLE FAILED: ${err instanceof Error ? err.message : err}`);
      await wipeAssignmentArtifacts(jack.id).catch(() => {});
    }
  }

  const m = await prisma.conceptMastery.findMany({ where: { userId: jack.id }, select: { subject: true, topic: true, mastery: true, attempts: true } });
  const evidence = await (prisma as any).learningEvidence?.count ? await (prisma as any).learningEvidence.count({ where: { userId: jack.id } }) : 'n/a';
  console.log('\n=== FINAL STATE AFTER 2 MONTHS ===');
  console.log('mastery rows:', JSON.stringify(m));
  console.log('evidence ledger rows:', evidence);
  await prisma.$disconnect();
  process.exit(0);
})().catch((e) => { console.error('SIM FAILED:', e?.message); process.exit(1); });
