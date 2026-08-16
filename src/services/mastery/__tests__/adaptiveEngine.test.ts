import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/services/mastery/adaptivePlanner', () => ({ selectPlan: vi.fn() }));
vi.mock('@/services/mastery/adaptiveGenerator', () => ({ generateAssignment: vi.fn() }));
vi.mock('@/config/db/prisma', () => {
  const mock = {
    user: { findUnique: vi.fn() },
    assignment: { findFirst: vi.fn(), create: vi.fn() },
    assignmentQuestion: { create: vi.fn() },
  };
  return { default: mock };
});

import { selectPlan } from '@/services/mastery/adaptivePlanner';
import { generateAssignment } from '@/services/mastery/adaptiveGenerator';
import prisma from '@/config/db/prisma';
import { generateAdaptiveAssignment } from '@/services/mastery/adaptiveEngine';

const ms = selectPlan as unknown as ReturnType<typeof vi.fn>;
const mg = generateAssignment as unknown as ReturnType<typeof vi.fn>;
const mp = prisma as unknown as {
  user: { findUnique: ReturnType<typeof vi.fn> };
  assignment: { findFirst: ReturnType<typeof vi.fn>; create: ReturnType<typeof vi.fn> };
  assignmentQuestion: { create: ReturnType<typeof vi.fn> };
};

const plan: any = { userId: 'u1', conceptId: 'c1', subject: 'Math', topic: 'Probability', reason: 'PERSISTENT_WEAKNESS', assignmentType: 'remediation', difficulty: 'foundation', strategy: 's', sourceType: 'mastery', sourceIds: ['m1'], evidenceSummary: 'e', promptVersion: 'adaptive-engine-v1' };
const gen: any = { title: 'T', description: 'D', learningObjective: 'L', estimatedMinutes: 15, questions: [
  { type: 'mcq', prompt: 'q1', options: ['a', 'b'], correctAnswer: 'a', points: 1, difficulty: 'foundation' },
  { type: 'true_false', prompt: 'q2', correctAnswer: 'true', points: 1, difficulty: 'foundation' },
  { type: 'numeric', prompt: 'q3', correctAnswer: '2', points: 1, difficulty: 'standard' },
] };

beforeEach(() => {
  vi.clearAllMocks();
  mp.user.findUnique.mockResolvedValue({ email: 'p@x.com', timezone: 'UTC' });
  mp.assignment.findFirst.mockResolvedValue(null); // no existing today
});

describe('generateAdaptiveAssignment', () => {
  it('returns null when the planner finds no history', async () => {
    ms.mockResolvedValue(null);
    expect(await generateAdaptiveAssignment('u1')).toBeNull();
    expect(mp.assignment.create).not.toHaveBeenCalled();
  });

  it('returns null when the generator fails', async () => {
    ms.mockResolvedValue(plan);
    mg.mockResolvedValue(null);
    expect(await generateAdaptiveAssignment('u1')).toBeNull();
    expect(mp.assignment.create).not.toHaveBeenCalled();
  });

  it('creates Assignment + questions (created:true) when none exists today', async () => {
    ms.mockResolvedValue(plan);
    mg.mockResolvedValue(gen);
    mp.assignment.create.mockResolvedValue({ id: 'a1' });
    mp.assignmentQuestion.create.mockResolvedValue({});
    const r = await generateAdaptiveAssignment('u1');
    expect(r).not.toBeNull();
    expect(r!.created).toBe(true);
    expect(r!.assignmentId).toBe('a1');
    const aData = mp.assignment.create.mock.calls[0][0].data;
    expect(aData.idempotencyKey).toContain('adaptive:u1:');
    expect(aData.conceptIds).toEqual(['c1']);
    expect(aData.courseId).toBeNull();
    expect(mp.assignmentQuestion.create).toHaveBeenCalledTimes(3);
  });

  it('is idempotent: returns existing (created:false) when one already exists today', async () => {
    mp.assignment.findFirst.mockResolvedValue({ id: 'a-existing' });
    const r = await generateAdaptiveAssignment('u1');
    expect(r).not.toBeNull();
    expect(r!.created).toBe(false);
    expect(r!.assignmentId).toBe('a-existing');
    expect(mp.assignment.create).not.toHaveBeenCalled();
    expect(ms).not.toHaveBeenCalled();
  });
});
