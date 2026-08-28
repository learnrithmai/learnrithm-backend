import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/config/db/prisma', () => {
  const prisma = {
    user: { findUnique: vi.fn().mockResolvedValue({ email: 'learner@test.com' }) },
    conceptMastery: { findMany: vi.fn().mockResolvedValue([]) },
    quizResult: { count: vi.fn().mockResolvedValue(0) },
    course: { count: vi.fn().mockResolvedValue(0) },
    learningEvidence: { findMany: vi.fn().mockResolvedValue([]) },
  };
  return { default: prisma, prisma };
});

import prisma from '@/config/db/prisma';
import { buildLearnerContext, subjectsRelated } from '../learnerContextService';

beforeEach(() => vi.clearAllMocks());

const masteryRow = (over: Partial<Record<string, unknown>> = {}) => ({
  conceptId: 'c1', subject: 'Statistics', topic: 'Probability', mastery: 0.4, confidence: 0.7, attempts: 5, trend: 'declining', updatedAt: new Date(), ...over,
});

describe('buildLearnerContext', () => {
  it('new learner: no history → isNewLearner with balanced hint', async () => {
    (prisma.conceptMastery.findMany as any).mockResolvedValue([]);
    const ctx = await buildLearnerContext({ userId: 'u1', courseSubject: 'Statistics' });
    expect(ctx.isNewLearner).toBe(true);
    expect(ctx.strengths).toEqual([]);
    expect(ctx.weaknesses).toEqual([]);
  });

  it('classifies strengths and weaknesses from verified mastery', async () => {
    (prisma.conceptMastery.findMany as any).mockResolvedValue([
      masteryRow({ conceptId: 'a', topic: 'Mean', mastery: 0.92, confidence: 0.9, attempts: 12 }),
      masteryRow({ conceptId: 'b', topic: 'Probability', mastery: 0.34, confidence: 0.8, attempts: 6 }),
      // Below attempt threshold — NOT a verified weakness
      masteryRow({ conceptId: 'c', topic: 'Sampling', mastery: 0.2, confidence: 0.1, attempts: 1 }),
    ]);
    const ctx = await buildLearnerContext({ userId: 'u1', courseSubject: 'Statistics' });
    expect(ctx.isNewLearner).toBe(false);
    expect(ctx.strengths.map((s) => s.topic)).toEqual(['Mean']);
    expect(ctx.weaknesses.map((w) => w.topic)).toEqual(['Probability']);
  });

  it('one low-attempt row never counts as a weakness (no over-personalization)', async () => {
    (prisma.conceptMastery.findMany as any).mockResolvedValue([
      masteryRow({ topic: 'Sampling', mastery: 0.1, attempts: 1, confidence: 0.1 }),
    ]);
    const ctx = await buildLearnerContext({ userId: 'u1', courseSubject: 'Statistics' });
    expect(ctx.weaknesses).toEqual([]);
  });

  it('degrades to new-learner on DB failure (swallow-safe)', async () => {
    (prisma.conceptMastery.findMany as any).mockRejectedValue(new Error('db down'));
    const ctx = await buildLearnerContext({ userId: 'u1', courseSubject: 'Statistics' });
    expect(ctx.isNewLearner).toBe(true);
  });

  it('anonymous user → generic context without DB reads', async () => {
    const ctx = await buildLearnerContext({ userId: 'anonymous', courseSubject: 'X' });
    expect(ctx.isNewLearner).toBe(true);
    expect(prisma.conceptMastery.findMany).not.toHaveBeenCalled();
  });

  it('derives teaching hint from weaknesses + low recent accuracy', async () => {
    (prisma.conceptMastery.findMany as any).mockResolvedValue([
      masteryRow({ topic: 'Probability', mastery: 0.3, attempts: 5 }),
    ]);
    (prisma.learningEvidence.findMany as any).mockResolvedValue(
      Array.from({ length: 5 }, (_, i) => ({ score: i < 2 ? 0.2 : 0.5, correct: null }))
    );
    const ctx = await buildLearnerContext({ userId: 'u1', courseSubject: 'Statistics' });
    expect(ctx.teachingHint).toMatch(/Slow down on Probability/);
  });
});

describe('subjectsRelated', () => {
  it('matches exact and token-overlapping subjects', () => {
    expect(subjectsRelated('Mathematics', 'math')).toBe(true);
    expect(subjectsRelated('Statistics', 'statistics')).toBe(true);
    expect(subjectsRelated('Chemistry', 'History')).toBe(false);
  });
});
