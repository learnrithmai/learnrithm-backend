// Course-generation jobs must survive a container restart: a poll that misses
// in-memory state reads the MongoDB copy, and a lost in-flight job is reported
// as failed (not 404 "Job not found").
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/config/db/prisma', () => ({ default: {} }));
vi.mock('@/utils/chalkLogger', () => ({
  default: { info: vi.fn(), success: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

import jobManager from '@/services/jobs/jobManager';
import {
  __setRunCommandForTests,
  getJobAnywhere,
  installJobPersistence,
  INTERRUPTED_AFTER_MS,
  INTERRUPTED_ERROR,
} from '@/services/jobs/jobStore';

const store = new Map<string, Record<string, unknown>>();
const runCommand = vi.fn(async (cmd: Record<string, any>) => {
  if (cmd.update) {
    for (const u of cmd.updates) store.set(u.q._id, { _id: u.q._id, ...(store.get(u.q._id) ?? {}), ...u.u.$set });
    return { ok: 1 };
  }
  if (cmd.find) {
    const doc = store.get(cmd.filter._id);
    return { cursor: { firstBatch: doc ? [doc] : [] } };
  }
  return { ok: 1 };
});

beforeEach(() => {
  store.clear();
  runCommand.mockClear();
  __setRunCommandForTests(runCommand);
  installJobPersistence();
});

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('jobStore', () => {
  it('mirrors job changes and serves a completed job after the in-memory copy is gone', async () => {
    const jobId = jobManager.createJob('u1', 'course-generation');
    jobManager.updateProgress(jobId, { percentage: 35 });
    jobManager.completeJob(jobId, { mainTopic: 'x' });
    await flush(); await flush();

    // Simulate another container: memory miss.
    const spy = vi.spyOn(jobManager, 'getJob').mockReturnValue(null);
    const job = await getJobAnywhere(jobId, 'u1');
    expect(job?.status).toBe('completed');
    expect(job?.result).toEqual({ mainTopic: 'x' });
    expect(await getJobAnywhere(jobId, 'someone-else')).toBeNull();
    spy.mockRestore();
  });

  it('reports an in-flight job with no recent progress as failed (interrupted)', async () => {
    store.set('job_old', {
      _id: 'job_old', userId: 'u1', type: 'course-generation', status: 'processing',
      progress: { step: 2, totalSteps: 5, currentStepName: 'x', percentage: 35 },
      createdAtMs: Date.now() - INTERRUPTED_AFTER_MS - 60_000,
      updatedAtMs: Date.now() - INTERRUPTED_AFTER_MS - 1000,
    });
    const job = await getJobAnywhere('job_old', 'u1');
    expect(job?.status).toBe('failed');
    expect(job?.error).toBe(INTERRUPTED_ERROR);
  });

  it('keeps reporting a recently-updated job from another instance as processing', async () => {
    store.set('job_live', {
      _id: 'job_live', userId: 'u1', type: 'course-generation', status: 'processing',
      progress: { step: 2, totalSteps: 5, currentStepName: 'x', percentage: 35 },
      createdAtMs: Date.now() - 60_000, updatedAtMs: Date.now() - 10_000,
    });
    expect((await getJobAnywhere('job_live', 'u1'))?.status).toBe('processing');
  });

  it('returns null for an unknown job', async () => {
    expect(await getJobAnywhere('nope', 'u1')).toBeNull();
  });
});
