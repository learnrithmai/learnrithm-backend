import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/config/db/prisma', () => {
  const mock = { learningEvidence: { upsert: vi.fn(), findMany: vi.fn() } };
  return { default: mock };
});

vi.mock('@/services/mastery/conceptMasteryService', () => ({
  applyEvidence: vi.fn().mockResolvedValue(undefined),
}));

import prisma from '@/config/db/prisma';
import { recordEvidence, recordQuizEvidence, recordAggregateEvidence } from '@/services/mastery/learningEvidenceService';

const mp = prisma as unknown as {
  learningEvidence: { upsert: ReturnType<typeof vi.fn>; findMany: ReturnType<typeof vi.fn> };
};

beforeEach(() => vi.clearAllMocks());

describe('recordEvidence — idempotency', () => {
  it('builds idempotencyKey and upserts', async () => {
    mp.learningEvidence.upsert.mockResolvedValue({ id: 'e1', observedAt: new Date() });
    await recordEvidence({ userId: 'u1', conceptId: 'c1', source: 'quiz', sourceId: 'qr1', questionId: 'q1', correct: true });
    const arg = mp.learningEvidence.upsert.mock.calls[0][0];
    expect(arg.where.userId_idempotencyKey).toEqual({ userId: 'u1', idempotencyKey: 'quiz:qr1:c1:q1' });
    expect(arg.create.correct).toBe(true);
  });
  it('maps a duplicate emission to a no-op (same key → upsert update:{})', async () => {
    mp.learningEvidence.upsert.mockResolvedValue({ id: 'e1', observedAt: new Date() });
    await recordEvidence({ userId: 'u1', conceptId: 'c1', source: 'quiz', sourceId: 'qr1', questionId: 'q1', correct: true });
    await recordEvidence({ userId: 'u1', conceptId: 'c1', source: 'quiz', sourceId: 'qr1', questionId: 'q1', correct: false });
    expect(mp.learningEvidence.upsert).toHaveBeenCalledTimes(2);
  });
  it('is swallow-safe — never throws on DB error', async () => {
    mp.learningEvidence.upsert.mockRejectedValue(new Error('db down'));
    await expect(recordEvidence({ userId: 'u1', conceptId: 'c1', source: 'quiz', correct: true })).resolves.toBeNull();
  });
  it('rejects anonymous/empty userId without writing', async () => {
    await recordEvidence({ userId: 'anonymous', conceptId: 'c1', source: 'quiz', correct: true });
    expect(mp.learningEvidence.upsert).not.toHaveBeenCalled();
  });
});

describe('recordQuizEvidence — per-question', () => {
  it('emits one row per question; uses userAnswer ?? selectedAnswer', async () => {
    mp.learningEvidence.upsert.mockResolvedValue({ id: 'e', observedAt: new Date() });
    await recordQuizEvidence({
      userId: 'u1', quizResultId: 'qr1', conceptId: 'c1',
      questions: [
        { id: 'q1', userAnswer: 'A', correctAnswer: 'A' },
        { id: 'q2', selectedAnswer: 'C', correctAnswer: 'C' },
        { id: 'q3', userAnswer: 'B', correctAnswer: 'D' },
        { id: 'q4', correctAnswer: 'D' },
      ],
    });
    expect(mp.learningEvidence.upsert).toHaveBeenCalledTimes(4);
    const calls = mp.learningEvidence.upsert.mock.calls.map((c: any) => c[0].create);
    expect(calls[0].correct).toBe(true);
    expect(calls[1].correct).toBe(true);
    expect(calls[2].correct).toBe(false);
    expect(calls[3].correct).toBe(false);
  });
});

describe('recordAggregateEvidence — one row', () => {
  it('writes a single score row with a distinct key per sourceId', async () => {
    mp.learningEvidence.upsert.mockResolvedValue({ id: 'e', observedAt: new Date() });
    await recordAggregateEvidence({ userId: 'u1', source: 'lesson', sourceId: 'lesson:Algebra:Linear:2026-08-13', conceptId: 'c1', score: 0.62, weight: 5 });
    expect(mp.learningEvidence.upsert).toHaveBeenCalledTimes(1);
    const create = mp.learningEvidence.upsert.mock.calls[0][0].create;
    expect(create.score).toBeCloseTo(0.62);
    expect(create.weight).toBe(5);
    expect(create.correct).toBeNull();
    expect(create.idempotencyKey).toBe('lesson:lesson:Algebra:Linear:2026-08-13:c1:');
  });
});
