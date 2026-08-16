import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/config/db/prisma', () => {
  const mock = {
    conceptMastery: { upsert: vi.fn(), findUnique: vi.fn(), findMany: vi.fn(), deleteMany: vi.fn() },
    learningEvidence: { findMany: vi.fn() },
    concept: { findUnique: vi.fn() },
  };
  return { default: mock };
});

import prisma from '@/config/db/prisma';
import { getMastery, getWeakConcepts, applyEvidence, recomputeMastery } from '@/services/mastery/conceptMasteryService';

const mp = prisma as unknown as {
  conceptMastery: { upsert: ReturnType<typeof vi.fn>; findUnique: ReturnType<typeof vi.fn>; findMany: ReturnType<typeof vi.fn>; deleteMany: ReturnType<typeof vi.fn> };
  learningEvidence: { findMany: ReturnType<typeof vi.fn> };
  concept: { findUnique: ReturnType<typeof vi.fn> };
};

beforeEach(() => vi.clearAllMocks());

describe('getMastery', () => {
  it('returns the stored row', async () => {
    mp.conceptMastery.findUnique.mockResolvedValue({ mastery: 0.7, confidence: 0.9 });
    expect((await getMastery('u1', 'c1'))?.mastery).toBe(0.7);
  });
});

describe('applyEvidence — incremental', () => {
  it('recomputes mastery from the concept\'s recent evidence (incl. just-inserted rows) and upserts', async () => {
    mp.learningEvidence.findMany.mockResolvedValue([
      { correct: true, score: null, weight: 1, observedAt: new Date(), difficulty: null },
      { correct: true, score: null, weight: 1, observedAt: new Date(), difficulty: null },
      { correct: false, score: null, weight: 1, observedAt: new Date(), difficulty: null },
    ]);
    mp.concept.findUnique.mockResolvedValue({ subject: 'Math', topic: 'Probability' });
    mp.conceptMastery.upsert.mockResolvedValue({});
    await applyEvidence({ userId: 'u1', conceptId: 'c1' });
    expect(mp.conceptMastery.upsert).toHaveBeenCalledTimes(1);
    const create = mp.conceptMastery.upsert.mock.calls[0][0].create;
    expect(create.attempts).toBe(3);
    expect(create.mastery).toBeGreaterThan(0);
  });
});

describe('getWeakConcepts', () => {
  it('returns concepts below the threshold, ascending', async () => {
    mp.conceptMastery.findMany.mockResolvedValue([
      { conceptId: 'c1', mastery: 0.2, subject: 'Math', topic: 'A' },
      { conceptId: 'c2', mastery: 0.4, subject: 'Math', topic: 'B' },
    ]);
    const weak = await getWeakConcepts('u1', { limit: 5 });
    expect(weak).toHaveLength(2);
    expect(weak[0].conceptId).toBe('c1');
  });
});

describe('recomputeMastery — full reconciliation', () => {
  it('rebuilds from ALL evidence for (user, concept)', async () => {
    mp.learningEvidence.findMany.mockResolvedValue([
      { correct: false, score: null, weight: 1, observedAt: new Date(), difficulty: null },
      { correct: true, score: null, weight: 1, observedAt: new Date(), difficulty: null },
    ]);
    mp.concept.findUnique.mockResolvedValue({ subject: 'Math', topic: 'Probability' });
    mp.conceptMastery.upsert.mockResolvedValue({});
    await recomputeMastery('u1', 'c1');
    expect(mp.conceptMastery.upsert).toHaveBeenCalledTimes(1);
    expect(mp.conceptMastery.upsert.mock.calls[0][0].create.attempts).toBe(2);
  });
});
