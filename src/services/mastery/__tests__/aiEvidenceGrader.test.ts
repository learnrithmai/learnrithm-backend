import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/services/openai/openaiService', () => ({
  default: { chatCompletion: vi.fn().mockResolvedValue({ content: '', model: 'gpt-4o-mini', usage: {} }) },
}));
vi.mock('@/config/db/prisma', () => {
  const prisma = {
    learningEvidence: { findMany: vi.fn().mockResolvedValue([]), upsert: vi.fn().mockResolvedValue({ id: 'ev-1' }) },
    concept: { findMany: vi.fn().mockResolvedValue([]) },
    conceptMastery: { findMany: vi.fn().mockResolvedValue([]) },
  };
  return { default: prisma, prisma };
});
vi.mock('@/services/openai/costTracker', () => ({ default: { track: vi.fn() } }));
vi.mock('@/services/concept/conceptService', () => ({
  resolveOrCreateConcept: vi.fn().mockResolvedValue({ id: 'c-topic' }),
}));
vi.mock('@/services/mastery/learningEvidenceService', () => ({
  recordQuizEvidence: vi.fn().mockResolvedValue(undefined),
  recordAggregateEvidence: vi.fn().mockResolvedValue(undefined),
  recordEvidence: vi.fn().mockResolvedValue('ev-ai'),
}));
vi.mock('@/services/mastery/conceptMasteryService', () => ({
  applyEvidence: vi.fn().mockResolvedValue(null),
  getWeakConcepts: vi.fn().mockResolvedValue([]),
}));

import openAIService from '@/services/openai/openaiService';
import { recordEvidence } from '@/services/mastery/learningEvidenceService';
import { applyEvidence } from '@/services/mastery/conceptMasteryService';
import { assessAnswer, AI_EVIDENCE_WEIGHT, MAX_ASSESSMENTS_PER_SAVE } from '../aiEvidenceGrader';
import { emitQuizEvidence } from '../learningEventWiring';

const goodAssessment = JSON.stringify({
  understood: 0.7,
  errorType: 'CALCULATION_ERROR',
  misconception: 'Right approach but divided instead of multiplying.',
});

beforeEach(() => vi.clearAllMocks());

describe('assessAnswer', () => {
  it('returns a validated assessment for a near-miss wrong answer', async () => {
    (openAIService.chatCompletion as any).mockResolvedValue({ content: goodAssessment, model: 'gpt-4o-mini', usage: {} });
    const a = await assessAnswer({
      question: 'A die is rolled twice. P(sum = 7)?',
      options: ['1/6', '1/12', '5/36', '1/4'],
      userAnswer: '1/12',
      correctAnswer: '1/6',
      explanation: '6 of 36 outcomes sum to 7.',
      concept: 'Probability',
    });
    expect(a).not.toBeNull();
    expect(a!.understood).toBe(0.7);
    expect(a!.errorType).toBe('CALCULATION_ERROR');
    expect(a!.misconception).toContain('divided');
  });

  it('clamps out-of-range scores', async () => {
    (openAIService.chatCompletion as any).mockResolvedValue({
      content: JSON.stringify({ understood: 1.7, errorType: 'GUESS' }), model: 'gpt-4o-mini', usage: {},
    });
    const a = await assessAnswer({ question: 'Q?', userAnswer: 'x', correctAnswer: 'y' });
    expect(a!.understood).toBe(1);
  });

  it('returns null on malformed AI JSON (never throws)', async () => {
    (openAIService.chatCompletion as any).mockResolvedValue({ content: '{oops', model: 'gpt-4o-mini', usage: {} });
    expect(await assessAnswer({ question: 'Q?', userAnswer: 'x' })).toBeNull();
  });

  it('returns null on AI failure (never throws)', async () => {
    (openAIService.chatCompletion as any).mockRejectedValue(new Error('429'));
    expect(await assessAnswer({ question: 'Q?', userAnswer: 'x' })).toBeNull();
  });

  it('skips calls when there is no question text', async () => {
    expect(await assessAnswer({ userAnswer: 'x', correctAnswer: 'y' })).toBeNull();
    expect(openAIService.chatCompletion).not.toHaveBeenCalled();
  });
});

describe('emitQuizEvidence AI rows', () => {
  it('records an AI understanding row for each failed answer WITH question text', async () => {
    (openAIService.chatCompletion as any).mockResolvedValue({ content: goodAssessment, model: 'gpt-4o-mini', usage: {} });
    await emitQuizEvidence({
      userId: 'u1',
      quizResultId: 'qr1',
      topic: 'Probability',
      questions: [
        { id: 'q1', userAnswer: 'A', correctAnswer: 'A', question: 'Correct one' },
        { id: 'q2', userAnswer: 'B', correctAnswer: 'A', question: 'Wrong but near miss — what is P(A|B)?', explanation: 'exp' },
        // wrong but NO question text → skipped
        { id: 'q3', userAnswer: 'C', correctAnswer: 'A' },
      ],
    });
    const aiRows = (recordEvidence as any).mock.calls.filter((c: any[]) => c[0]?.metadata?.aiAssessment);
    expect(aiRows).toHaveLength(1);
    expect(aiRows[0][0]).toMatchObject({
      conceptId: 'c-topic',
      score: 0.7,
      weight: AI_EVIDENCE_WEIGHT,
      questionId: 'q2-ai',
    });
    expect(applyEvidence).toHaveBeenCalledWith({ userId: 'u1', conceptId: 'c-topic' });
  });

  it('bounds AI calls per save (cost guard)', async () => {
    (openAIService.chatCompletion as any).mockResolvedValue({ content: goodAssessment, model: 'gpt-4o-mini', usage: {} });
    const many = Array.from({ length: 12 }, (_, i) => ({
      id: `q${i}`, userAnswer: 'wrong', correctAnswer: 'right', question: `Question text ${i}`,
    }));
    await emitQuizEvidence({ userId: 'u1', quizResultId: 'qr2', topic: 'Probability', questions: many });
    const aiRows = (recordEvidence as any).mock.calls.filter((c: any[]) => c[0]?.metadata?.aiAssessment);
    expect(aiRows.length).toBeLessThanOrEqual(MAX_ASSESSMENTS_PER_SAVE);
  });

  it('AI failure degrades to objective-only evidence (no throw, no AI row)', async () => {
    (openAIService.chatCompletion as any).mockRejectedValue(new Error('timeout'));
    await expect(emitQuizEvidence({
      userId: 'u1', quizResultId: 'qr3', topic: 'Probability',
      questions: [{ id: 'q1', userAnswer: 'B', correctAnswer: 'A', question: 'Some question' }],
    })).resolves.toBeUndefined();
    expect(recordEvidence).not.toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ aiAssessment: true }) }));
  });
});
