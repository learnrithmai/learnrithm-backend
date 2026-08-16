import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/services/mastery/conceptMasteryService', () => ({
  getWeakConcepts: vi.fn(),
}));
vi.mock('@/config/db/prisma', () => {
  const mock = { conceptMastery: { findMany: vi.fn() } };
  return { default: mock };
});

import { getWeakConcepts } from '@/services/mastery/conceptMasteryService';
import prisma from '@/config/db/prisma';
import { selectPlan } from '@/services/mastery/adaptivePlanner';

const mg = getWeakConcepts as unknown as { mockResolvedValue: (v: any) => void };
const mp = prisma as unknown as { conceptMastery: { findMany: { mockResolvedValue: (v: any) => void } } };

beforeEach(() => vi.clearAllMocks());

describe('selectPlan', () => {
  it('picks the weakest concept (enough attempts) → remediation/foundation', async () => {
    mg.mockResolvedValue([
      { id: 'm1', conceptId: 'c1', subject: 'Math', topic: 'Probability', mastery: 0.2, attempts: 4, correct: 1, incorrect: 3, recentAccuracy: 0.25 },
      { id: 'm2', conceptId: 'c2', subject: 'Math', topic: 'Algebra', mastery: 0.45, attempts: 3, correct: 1, incorrect: 2, recentAccuracy: 0.33 },
    ]);
    const plan = await selectPlan('u1');
    expect(plan).not.toBeNull();
    expect(plan!.conceptId).toBe('c1');
    expect(plan!.reason).toBe('PERSISTENT_WEAKNESS');
    expect(plan!.assignmentType).toBe('remediation');
    expect(plan!.difficulty).toBe('foundation');
    expect(plan!.strategy).toBe('persistent_weakness-remediation');
    expect(plan!.sourceIds).toEqual(['m1']);
    expect(plan!.evidenceSummary).toContain('Probability');
    expect(plan!.promptVersion).toBe('adaptive-engine-v1');
  });

  it('falls back to most-recent concept (DIAGNOSTIC) when no weak concept has enough attempts', async () => {
    mg.mockResolvedValue([{ id: 'm1', conceptId: 'c1', subject: 'Math', topic: 'T', mastery: 0.2, attempts: 1, correct: 0, incorrect: 1, recentAccuracy: 0 }]);
    mp.conceptMastery.findMany.mockResolvedValue([{ id: 'm9', conceptId: 'c9', subject: 'Math', topic: 'Recent', mastery: 0.6, attempts: 5, correct: 3, incorrect: 2, recentAccuracy: 0.6, updatedAt: new Date() }]);
    const plan = await selectPlan('u1');
    expect(plan).not.toBeNull();
    expect(plan!.reason).toBe('DIAGNOSTIC');
    expect(plan!.conceptId).toBe('c9');
  });

  it('returns null when the user has no mastery history at all', async () => {
    mg.mockResolvedValue([]);
    mp.conceptMastery.findMany.mockResolvedValue([]);
    expect(await selectPlan('u1')).toBeNull();
  });
});
