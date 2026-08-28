import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/services/jobs/jobManager', () => ({
  default: { updateProgress: vi.fn(), completeJob: vi.fn(), failJob: vi.fn() },
}));
vi.mock('@/services/openai/openaiService', () => ({
  default: { chatCompletion: vi.fn().mockResolvedValue({ content: '', model: 'gpt-4o-mini', usage: {} }) },
}));
vi.mock('@/services/openai/costTracker', () => ({ default: { track: vi.fn() } }));
vi.mock('@/services/youtube/youtubeService', () => ({
  default: { searchYouTubeVideos: vi.fn().mockResolvedValue({ videos: [] }) },
}));
vi.mock('@/services/concept/conceptService', () => ({
  resolveOrCreateConcept: vi.fn().mockResolvedValue({ id: 'concept-1' }),
}));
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

import openAIService from '@/services/openai/openaiService';
import jobManager from '@/services/jobs/jobManager';
import prisma from '@/config/db/prisma';
import { runAdaptiveCourseGeneration } from '../adaptiveCourseEngine';

const planJson = {
  courseGoal: 'Master probability',
  targetLevel: 'beginner',
  modules: [
    {
      title: 'Foundations', description: 'Basics', emphasis: 'standard', concepts: ['Sample Space'],
      lessons: [
        { title: 'Sample spaces', objective: 'Define a sample space', concepts: ['Sample Space'], estimatedMinutes: 10, difficulty: 'easy' },
      ],
    },
    {
      title: 'Bayes', description: 'Posterior', emphasis: 'extra-practice', rationale: 'weak', concepts: ['Bayes Theorem'],
      lessons: [
        { title: 'Bayes theorem', objective: 'Compute posteriors', concepts: ['Bayes Theorem'], estimatedMinutes: 15, difficulty: 'medium' },
      ],
    },
  ],
};

const baseInput = {
  course: 'Probability',
  subtopic: '',
  educationLevel: 'High School',
  language: 'English',
  selectedLevel: 'medium',
  topicCount: 2,
};

beforeEach(() => vi.clearAllMocks());

describe('runAdaptiveCourseGeneration', () => {
  it('full pipeline: plan → lessons → legacy shape with adaptive metadata', async () => {
    (openAIService.chatCompletion as any).mockImplementation(async (messages: any[]) => {
      const isPlanner = messages[0].content.includes("PERSONALIZED course plan");
      if (isPlanner) return { content: JSON.stringify(planJson), model: 'gpt-4o-mini', usage: {} };
      return { content: `## Lesson\n\n${'Substantial lesson body. '.repeat(20)}`, model: 'gpt-4o-mini', usage: {} };
    });

    const result = await runAdaptiveCourseGeneration('job-1', 'u1', baseInput);
    expect(result).not.toBeNull();
    expect(result!.success).toBe(true);
    const topics = result!.data['probability'];
    expect(topics).toHaveLength(2);
    expect(topics[0].subtopics[0].theory).toContain('## Lesson');
    expect(topics[0].subtopics[0].objective).toContain('sample space');
    expect(result!.adaptive.engine).toBe('adaptive-course-engine');
    expect(result!.adaptive.lessonsGenerated).toBe(2);
    expect(result!.adaptive.moduleEmphases[1].emphasis).toBe('extra-practice');
  });

  it('returns a REAL AI-generated description (courseGoal), never a generic template', async () => {
    (openAIService.chatCompletion as any).mockImplementation(async (messages: any[]) => {
      if (messages[0].content.includes("PERSONALIZED course plan")) {
        const personalized = { ...planJson, courseGoal: 'Build working understanding of Probability for this learner.' };
        return { content: JSON.stringify(personalized), model: 'gpt-4o-mini', usage: {} };
      }
      return { content: `## Lesson\n\n${'Substantial lesson body. '.repeat(20)}`, model: 'gpt-4o-mini', usage: {} };
    });

    const result = await runAdaptiveCourseGeneration('job-desc', 'u1', baseInput);
    expect(result).not.toBeNull();
    // Top-level description = the personalized courseGoal
    expect(result!.description).toBe('Build working understanding of Probability for this learner.');
    expect(result!.adaptive.courseGoal).toBe(result!.description);
    // The generic template the app used to fall back to must never appear
    expect(result!.description.toLowerCase()).not.toContain('ai-generated course');
    expect(result!.description.length).toBeGreaterThan(20);
  });

  it('description survives even on fallback planning (deterministic goal, not template)', async () => {
    (openAIService.chatCompletion as any).mockRejectedValue(new Error('429'));
    const result = await runAdaptiveCourseGeneration('job-desc-fallback', 'u1', baseInput);
    expect(result).not.toBeNull();
    expect(result!.description).toBeTruthy();
    expect(result!.description.length).toBeGreaterThan(10);
    expect(result!.description.toLowerCase()).not.toContain('ai-generated course');
  });

  it('planner AI total failure → deterministic fallback plan still produces a course (Phase 127)', async () => {
    (openAIService.chatCompletion as any).mockRejectedValue(new Error('429'));
    const result = await runAdaptiveCourseGeneration('job-2', 'u1', baseInput);
    expect(result).not.toBeNull();
    expect(result!.adaptive.plannerModel).toBe('fallback');
    expect(Object.values(result!.data)[0].length).toBeGreaterThan(0);
  });

  it('respects user-selected topics (wizard selections bypass planner LLM)', async () => {
    const result = await runAdaptiveCourseGeneration('job-3', 'u1', {
      ...baseInput,
      selectedTopics: [{ id: 't1', name: 'Algebra Basics', subtopics: ['Linear equations', 'Quadratics'] }],
    });
    expect(result).not.toBeNull();
    const topics = result!.data['probability'];
    expect(topics[0].title).toBe('Algebra Basics');
    expect(topics[0].subtopics.map((s) => s.title)).toEqual(['Linear equations', 'Quadratics']);
    // Planner LLM never called for selections
    const plannerCalls = (openAIService.chatCompletion as any).mock.calls.filter((c: any[]) => c[0][0].content.includes("PERSONALIZED course plan"));
    expect(plannerCalls.length).toBe(0);
  });

  it('reports learner context flags in metadata (Phase 79: explainable adaptation)', async () => {
    (prisma.conceptMastery.findMany as any).mockResolvedValue([
      { conceptId: 'c9', subject: 'Probability', topic: 'Bayes Theorem', mastery: 0.3, confidence: 0.8, attempts: 5, updatedAt: new Date() },
    ]);
    (openAIService.chatCompletion as any).mockImplementation(async (messages: any[]) => {
      if (messages[0].content.includes("PERSONALIZED course plan")) return { content: JSON.stringify(planJson), model: 'gpt-4o-mini', usage: {} };
      return { content: `## Lesson\n\n${'Substantial lesson body. '.repeat(20)}`, model: 'gpt-4o-mini', usage: {} };
    });
    const result = await runAdaptiveCourseGeneration('job-4', 'u1', baseInput);
    expect(result!.adaptive.weaknessesUsed).toContain('Bayes Theorem');
    expect(result!.adaptive.isNewLearner).toBe(false);
  });

  it('job progress is reported through the job manager', async () => {
    (openAIService.chatCompletion as any).mockImplementation(async (messages: any[]) => {
      if (messages[0].content.includes("PERSONALIZED course plan")) return { content: JSON.stringify(planJson), model: 'gpt-4o-mini', usage: {} };
      return { content: `## Lesson\n\n${'Substantial lesson body. '.repeat(20)}`, model: 'gpt-4o-mini', usage: {} };
    });
    await runAdaptiveCourseGeneration('job-5', 'u1', baseInput);
    const stepNames = (jobManager.updateProgress as any).mock.calls.map((c: any[]) => c[1].currentStepName);
    expect(stepNames.some((n: string) => /Understanding your learning profile/.test(n))).toBe(true);
    expect(stepNames.some((n: string) => /Creating your lessons/.test(n))).toBe(true);
  });
});
