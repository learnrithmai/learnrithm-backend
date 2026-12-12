// tests/controllers/jobResultEndpoint.spec.ts
//
// BUG-013 (2026-10-12): job lifecycle server-side contract —
//  1. the watchdog fails STALE jobs (no progress for 5 min), not slow-but-healthy ones;
//  2. GET /ai/jobs/:jobId/result serves the finished course (was a 404 landmine
//     the mobile client actually calls — expo AIGenerationProgress.tsx).
//
// Kept separate from courseGenerationFailure.spec.ts: mixing two controller
// imports in one vitest file corrupts mock resolution here.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request, Response } from 'express';

// ---------------------------------------------------------------------------
// Job watchdog + result endpoint
// ---------------------------------------------------------------------------

const { getJobSpy } = vi.hoisted(() => ({ getJobSpy: vi.fn() }));

vi.mock('@/services/jobs/jobManager', () => ({
  default: {
    getJob: getJobSpy,
    getTimeoutMs: () => 5 * 60 * 1000,
  },
}));
// No DB here: the durable job store falls back to nothing (memory only).
vi.mock('@/services/jobs/jobStore', () => ({
  getJobAnywhere: async (jobId: string, userId?: string) => getJobSpy(jobId, userId),
  cancelPersistedJob: async () => false,
  installJobPersistence: () => {},
}));
vi.mock('@/utils/usageUtils', () => ({
  canGenerateCourse: async () => ({ canGenerate: true }),
  incrementCourseCount: async () => ({}),
  canGenerateQuizQuestions: async () => ({ canGenerate: true }),
  incrementQuizQuestionCount: async () => ({}),
}));
vi.mock('@/services/course/courseGenerationService', () => ({
  runCourseGeneration: async () => ({}),
}));
vi.mock('@/utils/chalkLogger', () => ({
  default: {
    info: vi.fn(), success: vi.fn(), warning: vi.fn(), error: vi.fn(),
    debug: vi.fn(), warn: vi.fn(),
  },
}));

import { getJobResult, isJobStale } from '@/controllers/course-generation-controller';

describe('isJobStale (BUG-013 watchdog)', () => {
  const TIMEOUT = 5 * 60 * 1000;

  it('is stale when no progress for the full timeout', () => {
    const job = { updatedAt: new Date(Date.now() - TIMEOUT - 1000) };
    expect(isJobStale(job, Date.now(), TIMEOUT)).toBe(true);
  });

  it('is NOT stale for a job that reported progress 1 minute ago — even if started 6 minutes ago', () => {
    const job = { updatedAt: new Date(Date.now() - 60 * 1000) };
    expect(isJobStale(job, Date.now(), TIMEOUT)).toBe(false);
  });
});

describe('GET /ai/jobs/:jobId/result (was a 404 landmine)', () => {
  function makeResultReqRes(jobId: string) {
    const req = { method: 'GET', params: { jobId }, user: { id: 'result-user' } } as unknown as Request;
    const res: any = {
      statusCode: 0,
      jsonBody: undefined as any,
      status(code: number) { res.statusCode = code; return res; },
      json(body: any) { res.jsonBody = body; return res; },
    };
    return { req, res: res as Response & { statusCode: number; jsonBody: any } };
  }

  beforeEach(() => getJobSpy.mockReset());

  it('returns the completed course result', async () => {
    getJobSpy.mockReturnValue({ jobId: 'job_1', userId: 'result-user', status: 'completed', result: { data: {} } });

    const { req, res } = makeResultReqRes('job_1');
    await getJobResult(req, res);

    expect(res.statusCode).toBe(0); // 200
    expect(res.jsonBody.status).toBe('completed');
    expect(res.jsonBody.result).toEqual({ data: {} });
  });

  it('404s for a job the user does not own', async () => {
    getJobSpy.mockReturnValue(null);
    const { req, res } = makeResultReqRes('job_missing');
    await getJobResult(req, res);
    expect(res.statusCode).toBe(404);
  });

  it('409s with progress for a job that is still processing', async () => {
    getJobSpy.mockReturnValue({
      jobId: 'job_2', userId: 'result-user', status: 'processing',
      progress: { percentage: 45 },
    });
    const { req, res } = makeResultReqRes('job_2');
    await getJobResult(req, res);
    expect(res.statusCode).toBe(409);
    expect(res.jsonBody.status).toBe('processing');
    expect(res.jsonBody.progress.percentage).toBe(45);
  });
});
