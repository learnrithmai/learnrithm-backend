import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/config/db/prisma', () => {
  const prisma = {
    user: { findUnique: vi.fn().mockResolvedValue({ email: 'l@t.com' }) },
    conceptMastery: { findMany: vi.fn().mockResolvedValue([]) },
    quizResult: { count: vi.fn().mockResolvedValue(0) },
    course: { count: vi.fn().mockResolvedValue(0) },
    learningEvidence: { findMany: vi.fn().mockResolvedValue([]) },
  };
  return { default: prisma, prisma };
});
vi.mock('@/services/openai/openaiService', () => ({
  default: { chatCompletion: vi.fn().mockResolvedValue({ content: '', model: 'gpt-4o-mini', usage: {} }) },
}));
vi.mock('@/services/openai/costTracker', () => ({
  default: { track: vi.fn().mockResolvedValue(undefined) },
}));

import prisma from '@/config/db/prisma';
import openAIService from '@/services/openai/openaiService';
import { analyzePriorKnowledge, planPersonalizedCourse, CoursePlanSchema } from '../curriculumPlanner';

const baseInput = {
  userId: 'u1',
  course: 'Probability',
  subtopic: '',
  educationLevel: 'High School',
  difficulty: 'medium',
  language: 'English',
  topicCount: 4,
};

const validPlanJson = {
  courseGoal: 'Understand probability',
  targetLevel: 'beginner',
  modules: [
    {
      title: 'Foundations',
      description: 'Basics',
      emphasis: 'standard',
      concepts: ['Sample Space', 'Events'],
      lessons: [
        { title: 'What is a sample space', objective: 'Define sample spaces', concepts: ['Sample Space'], estimatedMinutes: 10, difficulty: 'easy' },
        { title: 'Events', objective: 'Identify events', concepts: ['Events'], estimatedMinutes: 10, difficulty: 'easy' },
      ],
    },
    {
      title: 'Conditional Probability',
      description: 'P(A|B)',
      emphasis: 'extra-practice',
      rationale: 'Learner weak here',
      concepts: ['Conditional Probability'],
      lessons: [
        { title: 'Conditional probability basics', objective: 'Compute P(A|B)', concepts: ['Conditional Probability'], estimatedMinutes: 15, difficulty: 'medium' },
      ],
    },
  ],
};

beforeEach(() => vi.clearAllMocks());

describe('planPersonalizedCourse', () => {
  it('new learner: planner prompt says "no learning history"', async () => {
    (openAIService.chatCompletion as any).mockResolvedValue({ content: JSON.stringify(validPlanJson), model: 'gpt-4o-mini', usage: {} });
    const result = await planPersonalizedCourse(baseInput);
    const userPrompt = (openAIService.chatCompletion as any).mock.calls[0][0][1].content;
    expect(userPrompt).toMatch(/No learning history yet/);
    expect(result.plan.modules).toHaveLength(2);
    expect(result.model).toBe('gpt-4o-mini');
  });

  it('weaknesses are injected into the planner prompt (Phase 121: persistent weakness)', async () => {
    (prisma.conceptMastery.findMany as any).mockResolvedValue([
      { conceptId: 'c1', subject: 'Probability', topic: 'Conditional Probability', mastery: 0.3, confidence: 0.8, attempts: 6, trend: 'declining', updatedAt: new Date() },
    ]);
    (openAIService.chatCompletion as any).mockResolvedValue({ content: JSON.stringify(validPlanJson), model: 'gpt-4o-mini', usage: {} });
    await planPersonalizedCourse(baseInput);
    const userPrompt = (openAIService.chatCompletion as any).mock.calls[0][0][1].content;
    expect(userPrompt).toMatch(/Conditional Probability \(weak: 30% over 6 questions\)/);
  });

  it('mastered concepts are listed as strengths the planner should not re-teach (Phase 122)', async () => {
    (prisma.conceptMastery.findMany as any).mockResolvedValue([
      { conceptId: 'c1', subject: 'Probability', topic: 'Sample Space', mastery: 0.95, confidence: 0.9, attempts: 11, updatedAt: new Date() },
    ]);
    (openAIService.chatCompletion as any).mockResolvedValue({ content: JSON.stringify(validPlanJson), model: 'gpt-4o-mini', usage: {} });
    await planPersonalizedCourse(baseInput);
    const userPrompt = (openAIService.chatCompletion as any).mock.calls[0][0][1].content;
    expect(userPrompt).toMatch(/Strengths \(do NOT re-teach at length\): Sample Space \(strong: 95% over 11 questions\)/);
  });

  it('malformed AI output → structured fallback plan, never a hard failure (Phase 127)', async () => {
    (openAIService.chatCompletion as any).mockResolvedValue({ content: 'not json at all {{{', model: 'gpt-4o-mini', usage: {} });
    const result = await planPersonalizedCourse(baseInput);
    expect(result.plan.modules.length).toBeGreaterThanOrEqual(2);
    expect(result.model).toBe('fallback');
    expect(result.plan.modules[0].lessons[0].objective).toBeTruthy();
  });

  it('AI throws → fallback plan (bounded failure)', async () => {
    (openAIService.chatCompletion as any).mockRejectedValue(new Error('429 rate limited'));
    const result = await planPersonalizedCourse(baseInput);
    expect(result.model).toBe('fallback');
    expect(result.plan.modules.length).toBeGreaterThan(0);
  });
});

describe('analyzePriorKnowledge', () => {
  const ctx: any = {
    isNewLearner: false,
    concepts: [
      { conceptId: 'a', subject: 'Probability', topic: 'Sample Space', mastery: 0.92, confidence: 0.9, attempts: 12 },
      { conceptId: 'b', subject: 'Probability', topic: 'Conditional Probability', mastery: 0.3, confidence: 0.8, attempts: 6 },
    ],
    strengths: [], weaknesses: [], teachingHint: '',
  };

  it('classifies known vs gap concepts against the plan', () => {
    const plan = CoursePlanSchema.parse(validPlanJson);
    const analysis = analyzePriorKnowledge(plan, ctx);
    expect(analysis.knownConcepts).toContain('Sample Space');
    expect(analysis.gapConcepts).toContain('Conditional Probability');
    expect(analysis.newConcepts).toContain('Events');
    expect(analysis.hasVerifiedHistory).toBe(true);
  });
});

describe('CoursePlanSchema validation (Phase 59)', () => {
  it('rejects a module with zero lessons', () => {
    const bad = JSON.parse(JSON.stringify(validPlanJson));
    bad.modules[0].lessons = [];
    expect(CoursePlanSchema.safeParse(bad).success).toBe(false);
  });
  it('rejects empty concepts on a lesson', () => {
    const bad = JSON.parse(JSON.stringify(validPlanJson));
    bad.modules[0].lessons[0].concepts = [];
    expect(CoursePlanSchema.safeParse(bad).success).toBe(false);
  });
  it('applies defaults for optional fields', () => {
    const minimal = JSON.parse(JSON.stringify(validPlanJson));
    delete minimal.modules[0].emphasis;
    const parsed = CoursePlanSchema.safeParse(minimal);
    expect(parsed.success).toBe(true);
    expect(parsed.data!.modules[0].emphasis).toBe('standard');
  });
});
