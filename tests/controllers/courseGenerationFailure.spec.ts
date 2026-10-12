// tests/controllers/courseGenerationFailure.spec.ts
//
// BUG-013/018 (2026-10-12): controller-level failure handling —
//  1. total quiz-AI failure returns a typed retryable 502 (was a raw throw -> opaque 500);
//  2. the job watchdog fails STALE jobs, not slow-but-healthy ones;
//  3. GET /ai/jobs/:jobId/result serves the finished course (was a 404 landmine).
//
// NOTE: mocks MUST use the same '@/' alias ids the source modules import with —
// relative-path mocks do not reliably match aliased imports under vitest here.

import { describe, it, expect, vi } from 'vitest';
import type { Request, Response } from 'express';

const { generateQuizSpy } = vi.hoisted(() => ({ generateQuizSpy: vi.fn() }));

vi.mock('@/services/openai/openaiService', () => ({
  default: { generateQuiz: generateQuizSpy },
  ChatMessage: {},
}));
vi.mock('@/services/openai/costTracker', () => ({ default: { track: async () => ({}) } }));
vi.mock('@/utils/chalkLogger', () => ({
  default: {
    info: vi.fn(), success: vi.fn(), warning: vi.fn(), error: vi.fn(),
    debug: vi.fn(), warn: vi.fn(),
  },
}));
vi.mock('@/utils/usageUtils', () => ({
  canGenerateQuizQuestions: async () => ({ canGenerate: true, remainingQuota: 100 }),
  incrementQuizQuestionCount: async () => ({}),
  canGenerateCourse: async () => ({ canGenerate: true }),
  incrementCourseCount: async () => ({}),
}));
vi.mock('@/services/course/courseGenerationService', () => ({
  runCourseGeneration: async () => ({}),
}));
vi.mock('@/services/quiz/quizExplanationVideos', () => ({
  attachExplanationVideos: async () => ({}),
}));
vi.mock('@/services/adTracking', () => ({ dispatchSearchEvent: async () => ({}) }));
vi.mock('@/config/db/prisma', () => ({
  default: {
    user: { findUnique: async () => ({ email: 'e2e@learnrithm.test' }) },
    generatedQuiz: { create: async () => ({}) },
  },
}));

import { generateQuiz } from '@/controllers/ai-controller';

function makeQuizReqRes() {
  const req = {
    method: 'POST',
    user: { id: 'quiz-user' },
    body: { topic: 'Photosynthesis', difficulty: 'easy', numberOfQuestions: 6 },
  } as unknown as Request;
  const res: any = {
    statusCode: 0,
    jsonBody: undefined as any,
    status(code: number) { res.statusCode = code; return res; },
    json(body: any) { res.jsonBody = body; return res; },
  };
  return { req, res: res as Response & { statusCode: number; jsonBody: any } };
}

describe('generateQuiz controller failure path', () => {
  // NOTE: no beforeEach(mockReset) — under vitest 3 resetting a spy that is
  // exported through a module-mock factory breaks the factory's binding for
  // the rest of the file (rejection escapes the controller's try/catch). Each
  // test sets its own implementation explicitly instead.

  it('total AI failure returns a typed retryable 502 (not a generic 500 or a hang)', async () => {
    generateQuizSpy.mockRejectedValue(new Error('All 3 quiz batches failed'));

    const { req, res } = makeQuizReqRes();
    await generateQuiz(req, res);

    expect(res.statusCode).toBe(502);
    expect(res.jsonBody.error).toBe('AI service temporarily unavailable');
    expect(res.jsonBody.retryable).toBe(true);
    expect(res.jsonBody.message).toMatch(/try again/i);
  });

  it('happy path still returns parsed questions', async () => {
    generateQuizSpy.mockResolvedValue({
      content: JSON.stringify({ questions: [{ question: 'Q1', options: ['a'], correctAnswer: 'a', explanation: 'e' }] }),
      model: 'gpt-4o-mini',
    });

    const { req, res } = makeQuizReqRes();
    await generateQuiz(req, res);

    expect(res.statusCode).toBe(0); // 200 via implicit res.json
    expect(res.jsonBody.questions).toHaveLength(1);
  });
});
