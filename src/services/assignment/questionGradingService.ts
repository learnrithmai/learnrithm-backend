/**
 * Professor Jerry — deterministic question grader (sub-project 6 core). Grades
 * objective (question-based) assignments by exact/normalized answer matching —
 * no AI tokens spent. Stores per-question results, and emits LearningEvidence so
 * the loop closes (graded assignment → mastery update). Essay AI grading remains
 * the fallback for non-question assignments.
 */
import prisma from '@/config/db/prisma';
import { assignmentGradeAward } from '@/services/xp/sourceAwards';
import { recordEvidence } from '@/services/mastery/learningEvidenceService';
import { applyEvidence } from '@/services/mastery/conceptMasteryService';
import { sendJerryGradedEmail } from '@/services/mastery/professorJerryComms';

const norm = (s: unknown): string => String(s ?? '').trim().toLowerCase();

/** true/false for correctness, or null if it can't be determined (no answer key). */
function matchAnswer(
  answer: string,
  q: { correctAnswer?: string | null; acceptableAnswers?: string[] }
): boolean | null {
  const a = norm(answer);
  if (!a) return false;
  const acceptable = (q.acceptableAnswers ?? []).map(norm);
  const key = q.correctAnswer != null ? norm(q.correctAnswer) : null;
  if (key === null && acceptable.length === 0) return null; // no key → can't grade objectively
  if (acceptable.includes(a)) return true;
  if (key !== null && key === a) return true;
  return false;
}

export async function gradeQuestionAssignment(args: {
  assignmentId: string;
  submissionId: string;
  assignment: { id: string; userId: string };
  assignmentTitle: string;
  userEmail: string;
  userName?: string;
  topic: string;
  questions: Array<{
    id: string;
    conceptIds: string[];
    points: number;
    correctAnswer?: string | null;
    acceptableAnswers?: string[];
    difficulty?: string | null;
  }>;
  answers: Array<{ questionId: string; answer: string }>;
}): Promise<void> {
  const start = Date.now();

  const results = args.questions.map((q) => {
    const ans = args.answers.find((x) => x.questionId === q.id || x.questionId === String(q.id));
    const correct = ans ? matchAnswer(ans.answer, q) : null;
    const possiblePoints = Number(q.points) || 1;
    return {
      questionId: String(q.id),
      conceptIds: q.conceptIds ?? [],
      correct,
      earnedPoints: correct === true ? possiblePoints : 0,
      possiblePoints,
      mistakeType: correct === false ? 'UNKNOWN' : null,
      feedback: null,
      gradingMethod: 'deterministic',
      studentAnswer: ans?.answer ?? null,
    };
  });

  const possible = results.reduce((s, r) => s + r.possiblePoints, 0) || 1;
  const earned = results.reduce((s, r) => s + r.earnedPoints, 0);
  const score = Math.round((earned / possible) * 100);

  // Build real feedback from the per-question results (no AI tokens needed) —
  // the grader previously stored empty arrays, so grade rows and the app's
  // feedback UI showed nothing useful.
  const qRows = await prisma.assignmentQuestion.findMany({
    where: { assignmentId: args.assignmentId },
    select: { id: true, prompt: true, explanation: true },
  });
  const qById = new Map(qRows.map((q) => [String(q.id), q as { prompt?: string | null; explanation?: string | null }]));
  const trunc = (s: unknown, n = 70): string => {
    const t = String(s ?? '').replace(/\s+/g, ' ').trim();
    return t.length > n ? t.slice(0, n - 1) + '…' : t;
  };

  const correctQs = results.filter((r) => r.correct === true);
  const wrongQs = results.filter((r) => r.correct === false);

  const strengths = [
    `${correctQs.length} of ${results.length} questions correct (${score}%)`,
    ...correctQs.slice(0, 2).map((r) => `Confident with: "${trunc(qById.get(r.questionId)?.prompt)}"`),
  ];
  const whereWentWrong = wrongQs.slice(0, 4).map((r) => {
    const q = qById.get(r.questionId);
    const explain = q?.explanation ? ` ${trunc(q.explanation, 90)}` : '';
    return `"${trunc(q?.prompt)}" — your answer: "${trunc(r.studentAnswer, 40)}".${explain}`;
  });
  const improvements = wrongQs.slice(0, 3).map((r) => `Revisit: "${trunc(qById.get(r.questionId)?.prompt)}"`);
  const aiSuggestions =
    score >= 80
      ? ['You clearly know this topic — ask your teacher for a harder set next time.']
      : score >= 50
        ? ['Review the questions you missed, then retry a similar set to lock it in.']
        : ['Re-read the lesson on this topic, then retry — start with the easier questions.'];
  const detailedFeedback = `You answered ${correctQs.length} of ${results.length} questions correctly (${score}%).`;

  await prisma.assignmentGrade.create({
    data: {
      assignmentId: args.assignmentId,
      submissionId: args.submissionId,
      score,
      maxScore: 100,
      accuracy: score,
      strengths,
      improvements,
      detailedFeedback,
      aiSuggestions,
      whereWentWrong,
      correctAnswer: null,
      gradedUsing: 'deterministic',
      gradingDuration: Date.now() - start,
      aiTokensUsed: 0,
      gradedAt: new Date(),
      questionResults: results as any,
    } as any,
  });

  await prisma.assignmentSubmission.update({
    where: { id: args.submissionId },
    data: { status: 'graded', gradedAt: new Date() },
  });

  // Update the parent Assignment status too (so the app's list reflects completion)
  await prisma.assignment.update({
    where: { id: args.assignmentId },
    data: { status: 'graded' }
  }).catch(() => {/* non-critical */});

  // XP for the grade, scaled by the score — once per assignment.
  void assignmentGradeAward(args.assignment.userId, args.assignmentId, score);

  // Close the loop: each graded question feeds the learner profile.
  for (const r of results) {
    const q = args.questions.find((x) => String(x.id) === r.questionId);
    for (const conceptId of r.conceptIds) {
      await recordEvidence({
        userId: args.assignment.userId,
        conceptId,
        source: 'assignment',
        sourceId: args.assignmentId,
        questionId: r.questionId,
        correct: r.correct,
        difficulty: q?.difficulty ?? undefined,
      });
    }
  }
  // recordEvidence only inserts the ledger row; recompute mastery per concept touched.
  const touched = [...new Set(results.flatMap((r) => r.conceptIds))];
  for (const conceptId of touched) {
    await applyEvidence({ userId: args.assignment.userId, conceptId });
  }

  const correctCount = results.filter((r) => r.correct === true).length;

  // Notify the student (fire-and-forget; a comms failure never blocks grading).
  void sendJerryGradedEmail({
    userEmail: args.userEmail,
    userName: args.userName ?? 'there',
    assignmentTitle: args.assignmentTitle,
    topic: args.topic,
    score,
    correctCount,
    totalCount: results.length,
  }).catch(() => { /* swallow */ });

  // Graded push with the real result ("8/10") and how many tips were left.
  const totalQs = results.length;
  void import('@/services/notifications/studyPushes.js')
    .then((m) =>
      m.notifyAssignmentGraded({
        assignmentId: args.assignmentId,
        scoreText: totalQs > 0 ? `${correctCount}/${totalQs}` : `${score}%`,
        tips: whereWentWrong.length,
        perfect: totalQs > 0 && correctCount === totalQs,
        target: totalQs > 0 ? `${totalQs}/${totalQs}` : undefined,
      })
    )
    .catch(() => { /* push never blocks grading */ });
}
