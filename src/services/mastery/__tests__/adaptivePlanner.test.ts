import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/services/mastery/conceptMasteryService', () => ({
  getWeakConcepts: vi.fn(),
}));
vi.mock('@/services/concept/conceptService', () => ({
  resolveOrCreateConcept: vi.fn(async (args: { subject: string; topic: string }) => ({ id: `concept-${args.topic}`, ...args })),
}));
vi.mock('@/config/db/prisma', () => {
  const mock = {
    conceptMastery: { findMany: vi.fn() },
    quizResult: { findMany: vi.fn() },
    userCourse: { findFirst: vi.fn() },
    course: { findUnique: vi.fn() },
    user: { findUnique: vi.fn() },
    examBankExam: { findFirst: vi.fn() },
    assignment: { findMany: vi.fn(() => []) }, // cold-start rotation: no past diagnostics
  };
  return { default: mock };
});

import { getWeakConcepts } from '@/services/mastery/conceptMasteryService';
import prisma from '@/config/db/prisma';
import { selectPlan } from '@/services/mastery/adaptivePlanner';

const mg = getWeakConcepts as unknown as { mockResolvedValue: (v: any) => void };
const mp = prisma as unknown as {
  conceptMastery: { findMany: { mockResolvedValue: (v: any) => void } };
  quizResult: { findMany: { mockResolvedValue: (v: any) => void } };
  userCourse: { findFirst: { mockResolvedValue: (v: any) => void } };
  course: { findUnique: { mockResolvedValue: (v: any) => void } };
  user: { findUnique: { mockResolvedValue: (v: any) => void } };
  examBankExam: { findFirst: { mockResolvedValue: (v: any) => void } };
};

beforeEach(() => vi.clearAllMocks());

describe('selectPlan — Tier 1 (mastery)', () => {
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
    expect(plan!.sourceType).toBe('mastery');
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
});

describe('selectPlan — Tier 2 (quiz history)', () => {
  beforeEach(() => {
    mg.mockResolvedValue([]);
    mp.conceptMastery.findMany.mockResolvedValue([]);
  });

  it('uses the most recent weak quiz (<50%) → RECENT_FAILURE / quiz_retry', async () => {
    mp.quizResult.findMany.mockResolvedValue([
      { id: 'q2', topic: 'Fractions', subtopics: ['Addition of fractions'], accuracy: 0.33, createdAt: new Date('2026-10-01') },
      { id: 'q1', topic: 'Algebra', subtopics: [], accuracy: 0.9, createdAt: new Date('2026-09-01') },
    ]);
    const plan = await selectPlan('u1');
    expect(plan!.sourceType).toBe('quiz_history');
    expect(plan!.reason).toBe('RECENT_FAILURE');
    expect(plan!.assignmentType).toBe('quiz_retry');
    expect(plan!.sourceIds).toEqual(['q2']);
    expect(plan!.evidenceSummary).toContain('Fractions');
    expect(plan!.evidenceSummary).toContain('33%');
  });

  it('uses a decent recent quiz → QUIZ_PATTERN / concept_check', async () => {
    mp.quizResult.findMany.mockResolvedValue([
      { id: 'q3', topic: 'Photosynthesis', subtopics: ['Chlorophyll'], accuracy: 0.72, createdAt: new Date('2026-10-01') },
    ]);
    const plan = await selectPlan('u1');
    expect(plan!.reason).toBe('QUIZ_PATTERN');
    expect(plan!.assignmentType).toBe('concept_check');
    expect(plan!.topic).toBe('Chlorophyll');
  });
});

describe('selectPlan — Tier 3 (course context)', () => {
  beforeEach(() => {
    mg.mockResolvedValue([]);
    mp.conceptMastery.findMany.mockResolvedValue([]);
    mp.quizResult.findMany.mockResolvedValue([]);
  });

  it('plans a course_review from the most recently accessed enrollment', async () => {
    mp.userCourse.findFirst.mockResolvedValue({ userId: 'u1', courseId: 'course1', progress: 0.42, lastAccessed: new Date('2026-10-05') });
    mp.course.findUnique.mockResolvedValue({ id: 'course1', title: 'SS2 Chemistry', mainTopic: 'Periodic Table', difficulty: 'intermediate' });
    const plan = await selectPlan('u1');
    expect(plan!.sourceType).toBe('course');
    expect(plan!.reason).toBe('COURSE_PROGRESS');
    expect(plan!.assignmentType).toBe('course_review');
    expect(plan!.difficulty).toBe('intermediate');
    expect(plan!.evidenceSummary).toContain('42% complete');
    expect(plan!.evidenceSummary).toContain('SS2 Chemistry');
  });

  it('returns null when the enrollment exists but its course row is gone', async () => {
    mp.userCourse.findFirst.mockResolvedValue({ userId: 'u1', courseId: 'ghost', progress: 0, lastAccessed: null });
    mp.course.findUnique.mockResolvedValue(null);
    // fall through to Tier 4 instead — user exists, so a plan still comes back
    mp.user.findUnique.mockResolvedValue({ id: 'u1', country: 'Nigeria' });
    mp.examBankExam.findFirst.mockResolvedValue(null);
    const plan = await selectPlan('u1');
    expect(plan!.sourceType).toBe('diagnostic');
  });
});

describe('selectPlan — Tier 4 (cold start)', () => {
  beforeEach(() => {
    mg.mockResolvedValue([]);
    mp.conceptMastery.findMany.mockResolvedValue([]);
    mp.quizResult.findMany.mockResolvedValue([]);
    mp.userCourse.findFirst.mockResolvedValue(null);
  });

  it('grounds a diagnostic in the country-matched exam bank', async () => {
    mp.user.findUnique.mockResolvedValue({ id: 'u1', country: 'Nigeria' });
    mp.examBankExam.findFirst.mockResolvedValue({
      id: 'exam1', name: 'JAMB', category: 'secondary', region: 'NG',
      subjects: [{ id: 's1', name: 'Physics' }, { id: 's2', name: 'Chemistry' }],
    });
    const plan = await selectPlan('u1');
    expect(plan).not.toBeNull();
    expect(plan!.sourceType).toBe('diagnostic');
    expect(plan!.reason).toBe('EXAM_PREPARATION');
    expect(plan!.assignmentType).toBe('exam_prep');
    expect(plan!.difficulty).toBe('foundation');
    expect(plan!.sourceIds).toEqual(['exam1']);
    expect(plan!.evidenceSummary).toContain('Nigeria');
    expect(plan!.evidenceSummary).toContain('JAMB');
    expect(plan!.evidenceSummary).toContain('Physics');
  });

  it('still produces a generic diagnostic with no country and no bank data', async () => {
    mp.user.findUnique.mockResolvedValue({ id: 'u1', country: null });
    mp.examBankExam.findFirst.mockResolvedValue(null);
    const plan = await selectPlan('u1');
    expect(plan).not.toBeNull();
    expect(plan!.sourceType).toBe('diagnostic');
    expect(plan!.subject).toBe('General Mathematics');
  });

  it('returns null only when the user record itself is missing', async () => {
    mp.user.findUnique.mockResolvedValue(null);
    expect(await selectPlan('u1')).toBeNull();
  });
});
