import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/config/db/prisma', () => {
  const prisma = {
    learningEvidence: { findMany: vi.fn().mockResolvedValue([]) },
    quizResult: { findMany: vi.fn().mockResolvedValue([]) },
    conceptMastery: { findMany: vi.fn().mockResolvedValue([]) },
    concept: { findMany: vi.fn().mockResolvedValue([]) },
  };
  return { default: prisma, prisma };
});

import prisma from '@/config/db/prisma';
import { generateCourseSummary } from '../courseSummaryService';

beforeEach(() => vi.clearAllMocks());

const base = { courseIdentifier: 'a1b2c3d4e5f6a7b8c9d0e1f2', userEmail: 'l@t.com', userId: 'u1' }; // real 24-hex ObjectId

describe('generateCourseSummary (Phase 41-43, 130: evidence-only claims)', () => {
  it('no evidence → honest empty report with guidance, no invented claims', async () => {
    const report = await generateCourseSummary(base);
    expect(report).not.toBeNull();
    expect(report!.headline).toBe('Course completed');
    expect(report!.learnedWell).toEqual([]);
    expect(report!.evidenceNote).toMatch(/No assessment evidence/);
  });

  it('classifies learned-well / improved / review from real mastery rows', async () => {
    (prisma.learningEvidence.findMany as any).mockResolvedValue([
      { conceptId: 'a', score: 0.9 }, { conceptId: 'b', score: 0.6 }, { conceptId: 'c', score: 0.3 },
    ]);
    (prisma.conceptMastery.findMany as any).mockResolvedValue([
      { conceptId: 'a', topic: 'Mean', mastery: 0.9, attempts: 8, trend: 'stable' },
      { conceptId: 'b', topic: 'Sampling', mastery: 0.6, attempts: 5, trend: 'improving' },
      { conceptId: 'c', topic: 'Normal Distribution', mastery: 0.4, attempts: 6, trend: 'declining' },
    ]);
    (prisma.concept.findMany as any).mockResolvedValue([
      { id: 'a', title: 'Mean' }, { id: 'b', title: 'Sampling' }, { id: 'c', title: 'Normal Distribution' },
    ]);
    const report = await generateCourseSummary(base);
    expect(report!.learnedWell.map((l) => l.concept)).toEqual(['Mean']);
    expect(report!.improved.map((l) => l.concept)).toEqual(['Sampling']);
    expect(report!.shouldReview.map((l) => l.concept)).toEqual(['Normal Distribution']);
    expect(report!.strongestArea).toBe('Mean');
    expect(report!.biggestChallenge).toBe('Normal Distribution');
  });

  it('quiz improvement claim only when both scores exist and differ ≥10 points', async () => {
    (prisma.learningEvidence.findMany as any).mockResolvedValue([{ conceptId: 'a', score: 0.5 }]);
    (prisma.conceptMastery.findMany as any).mockResolvedValue([
      { conceptId: 'a', topic: 'Probability', mastery: 0.7, attempts: 6, trend: 'stable' },
    ]);
    (prisma.quizResult.findMany as any).mockResolvedValue([
      { score: 48, createdAt: new Date('2026-08-01') },
      { score: 82, createdAt: new Date('2026-08-10') },
    ]);
    const report = await generateCourseSummary(base);
    expect(report!.quizPerformance).toEqual({ firstScore: 48, latestScore: 82, count: 2 });
    expect(report!.headline).toMatch(/improved from 48% to 82%/);
  });

  it('does not claim improvement from a single quiz', async () => {
    (prisma.learningEvidence.findMany as any).mockResolvedValue([{ conceptId: 'a', score: 0.5 }]);
    (prisma.conceptMastery.findMany as any).mockResolvedValue([]);
    (prisma.quizResult.findMany as any).mockResolvedValue([{ score: 100, createdAt: new Date() }]);
    const report = await generateCourseSummary(base);
    expect(report!.headline).not.toMatch(/improved/);
  });

  it('review recommendations: weak → 3 days, improving → 7 days', async () => {
    (prisma.learningEvidence.findMany as any).mockResolvedValue([{ conceptId: 'b' }, { conceptId: 'c' }]);
    (prisma.concept.findMany as any).mockResolvedValue([]);
    (prisma.quizResult.findMany as any).mockResolvedValue([]);
    (prisma.conceptMastery.findMany as any).mockResolvedValue([
      { conceptId: 'b', topic: 'Sampling', mastery: 0.4, attempts: 5, trend: 'stable' },
      { conceptId: 'c', topic: 'Variance', mastery: 0.65, attempts: 5, trend: 'improving' },
    ]);
    const report = await generateCourseSummary(base);
    const byConcept = Object.fromEntries(report!.recommendations.map((r) => [r.concept, r.reviewInDays]));
    expect(byConcept['Sampling']).toBe(3);
    expect(byConcept['Variance']).toBe(7);
  });

  it('journey narrative uses plain language, not internal scores', async () => {
    (prisma.learningEvidence.findMany as any).mockResolvedValue([{ conceptId: 'a' }, { conceptId: 'c' }]);
    (prisma.conceptMastery.findMany as any).mockResolvedValue([
      { conceptId: 'a', topic: 'Mean', mastery: 0.9, attempts: 6, trend: 'stable' },
      { conceptId: 'c', topic: 'Normal Distribution', mastery: 0.4, attempts: 6, trend: 'declining' },
    ]);
    const report = await generateCourseSummary(base);
    expect(report!.journey).toContain('Mean');
    expect(report!.journey).not.toMatch(/mastery probability = /);
  });

  it('DB failure → null (swallow-safe)', async () => {
    (prisma.learningEvidence.findMany as any).mockRejectedValue(new Error('db down'));
    const report = await generateCourseSummary(base);
    expect(report).toBeNull();
  });
});
