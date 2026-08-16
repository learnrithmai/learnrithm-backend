/**
 * LearningEvidence ledger recorder (Foundation §4.3). Idempotent via
 * @@unique([userId, idempotencyKey]); duplicate emissions are no-ops; a legitimate
 * retake (new sourceId) produces a distinct row. Swallow-safe: NEVER throws.
 */
import prisma from '@/config/db/prisma';
import { applyEvidence } from '@/services/mastery/conceptMasteryService';

export interface RecordEvidenceInput {
  userId: string;
  conceptId: string;
  source: 'quiz' | 'lesson' | 'assignment';
  sourceId?: string;
  questionId?: string;
  correct?: boolean | null;
  score?: number | null;
  difficulty?: string;
  weight?: number;
  metadata?: Record<string, unknown>;
  observedAt?: Date;
}

function evidenceKey(i: RecordEvidenceInput): string {
  return `${i.source}:${i.sourceId ?? ''}:${i.conceptId}:${i.questionId ?? ''}`;
}

export async function recordEvidence(input: RecordEvidenceInput): Promise<string | null> {
  if (!input?.userId || input.userId.trim() === '' || input.userId === 'anonymous') return null;
  try {
    const row = await prisma.learningEvidence.upsert({
      where: { userId_idempotencyKey: { userId: input.userId, idempotencyKey: evidenceKey(input) } },
      update: {},
      create: {
        userId: input.userId, conceptId: input.conceptId, source: input.source,
        sourceId: input.sourceId, questionId: input.questionId,
        correct: input.correct ?? null, score: input.score ?? null,
        difficulty: input.difficulty, weight: input.weight ?? 1,
        observedAt: input.observedAt ?? new Date(), idempotencyKey: evidenceKey(input),
        metadata: (input.metadata as never) ?? undefined,
      },
    });
    return row.id;
  } catch (err) {
    console.warn('[learningEvidence.recordEvidence] failed (swallowed)', { userId: input?.userId, err });
    return null;
  }
}

export interface QuizQuestionInput {
  id?: string | number;
  userAnswer?: string | null;
  selectedAnswer?: string | null;
  correctAnswer?: string | null;
  difficulty?: string;
}

export async function recordQuizEvidence(args: {
  userId: string; quizResultId: string; conceptId: string; questions: QuizQuestionInput[]; difficulty?: string;
}): Promise<void> {
  await Promise.all(args.questions.map((q, idx) => {
    const ua = q.userAnswer ?? q.selectedAnswer;
    const correct = ua != null && q.correctAnswer != null && String(ua).trim() === String(q.correctAnswer).trim();
    return recordEvidence({
      userId: args.userId, conceptId: args.conceptId, source: 'quiz', sourceId: args.quizResultId,
      questionId: q.id != null ? String(q.id) : `idx-${idx}`, correct, difficulty: q.difficulty ?? args.difficulty,
    });
  }));
  // Single mastery recompute over the recent window (includes the rows just inserted).
  await applyEvidence({ userId: args.userId, conceptId: args.conceptId }).catch(() => { /* swallow */ });
}

export async function recordAggregateEvidence(args: {
  userId: string; source: 'quiz' | 'lesson' | 'assignment'; sourceId: string; conceptId: string;
  score: number; weight?: number; difficulty?: string;
}): Promise<void> {
  await recordEvidence({
    userId: args.userId, conceptId: args.conceptId, source: args.source, sourceId: args.sourceId,
    correct: null, score: args.score, weight: args.weight ?? 1, difficulty: args.difficulty,
  });
  await applyEvidence({ userId: args.userId, conceptId: args.conceptId }).catch(() => { /* swallow */ });
}
