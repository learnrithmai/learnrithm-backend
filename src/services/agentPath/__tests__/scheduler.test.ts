/**
 * Jerry's Path — weekly pass + scheduler tests. The sibling pipeline modules
 * (dossier/planner/executor), comms and all externals are mocked — NO real AI,
 * email, push, DB, or cron side effects (initAgentPathScheduler is never
 * registered here; cron.schedule is only asserted).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/config/db/prisma', () => ({
  default: {
    user: { findMany: vi.fn() },
    agentPathCourse: { findUnique: vi.fn(), findMany: vi.fn(), upsert: vi.fn(), updateMany: vi.fn() },
    agentDecisionLog: { findFirst: vi.fn(), update: vi.fn() },
  },
}));
vi.mock('@/services/agentPath/dossier', () => ({ buildDossier: vi.fn() }));
vi.mock('@/services/agentPath/planner', () => ({ planForStudent: vi.fn() }));
vi.mock('@/services/agentPath/executor', () => ({ applyPlan: vi.fn() }));
vi.mock('@/services/agentPath/comms', () => ({ deliverBrief: vi.fn() }));
vi.mock('node-cron', () => ({ default: { schedule: vi.fn() } }));
vi.mock('@/utils/chalkLogger', () => ({
  default: { info: vi.fn(), warning: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn() },
}));

import prisma from '@/config/db/prisma';
import cron from 'node-cron';
import { buildDossier } from '@/services/agentPath/dossier';
import { planForStudent } from '@/services/agentPath/planner';
import { applyPlan } from '@/services/agentPath/executor';
import { deliverBrief } from '@/services/agentPath/comms';
import {
  runWeeklyAgentPathPass,
  initAgentPathScheduler,
  isShadowMode,
  AGENT_PATH_CRON,
  AGENT_PATH_RUN_CAP,
} from '@/services/agentPath/scheduler';
import type { Dossier, PathPlan } from '@/services/agentPath/types';

const mp = prisma as unknown as {
  user: { findMany: ReturnType<typeof vi.fn> };
  agentPathCourse: { findUnique: ReturnType<typeof vi.fn>; findMany: ReturnType<typeof vi.fn>; upsert: ReturnType<typeof vi.fn>; updateMany: ReturnType<typeof vi.fn> };
  agentDecisionLog: { findFirst: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn> };
};
const mBuildDossier = buildDossier as unknown as ReturnType<typeof vi.fn>;
const mPlan = planForStudent as unknown as ReturnType<typeof vi.fn>;
const mApply = applyPlan as unknown as ReturnType<typeof vi.fn>;
const mDeliver = deliverBrief as unknown as ReturnType<typeof vi.fn>;
const mCronSchedule = cron.schedule as unknown as ReturnType<typeof vi.fn>;

const PLAN: PathPlan = {
  updated_mastery_notes: 'notes',
  diagnosis: 'solves before finishing reading',
  actions: [{ type: 'add_lesson', topic: 'Word problems', objective: 'read fully first', difficulty: 'same', position: 'start' }],
  student_message: 'I rebuilt your course. Try the first lesson.',
  email_subject: 'Chidi, it is not the maths.',
  confidence: 'high',
};

const DOSSIER: Dossier = {
  lastWeekSnapshot: null,
  trend: 'Scores newest→oldest: 6/10. The NEWEST missed questions are: "mango question" (they answered: 120).',
  student: { userId: 'u1', name: 'Chidi', email: 'c@x.com', country: 'NG', educationLevel: 'JSS2', curriculum: null },
  interests: ['maths'],
  engagement: { daysActiveLastWeek: 3, streakDays: 2, daysSinceLastActive: 0 },
  subjectFocus: '',
  quizEvents: [
    {
      quizId: 'q1',
      courseId: null,
      topic: 'Fractions',
      score: 6,
      total: 10,
      takenAt: new Date().toISOString(),
      missedQuestions: [{ question: 'mango question', userAnswer: '120', correctAnswer: '135', explanation: 'delivery fee' }],
    },
  ],
  tutorSessions: [],
  path: null,
  examDate: null,
};

const EXECUTION = {
  courseId: '507f1f77bcf86cd799439011',
  created: true,
  lessonsAdded: [{ topic: 'Word problems', title: 'Read it like a detective' }],
  lessonsRemoved: [],
  reordered: [],
  generationFailures: [],
};

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.AGENT_PATH_SHADOW;
  mp.user.findMany.mockResolvedValue([{ id: 'u1' }, { id: 'u2' }]);
  mp.agentPathCourse.findMany.mockResolvedValue([]); // no paths — everyone is never-reached
  mp.agentPathCourse.findUnique.mockResolvedValue(null); // brand-new students (no Path row yet)
  mp.agentPathCourse.upsert.mockResolvedValue({});
  mp.agentPathCourse.updateMany.mockResolvedValue({ count: 1 });
  mp.agentDecisionLog.findFirst.mockResolvedValue(null);
  mp.agentDecisionLog.update.mockResolvedValue({});
  mBuildDossier.mockResolvedValue({ ...DOSSIER });
  mPlan.mockResolvedValue({ plan: { ...PLAN }, model: 'test-model-from-env' }); // PlannerResult { plan, model }
  mApply.mockResolvedValue({ ...EXECUTION });
  mDeliver.mockResolvedValue({ push: true, email: true });
});

afterEach(() => delete process.env.AGENT_PATH_SHADOW);

describe('runWeeklyAgentPathPass — live mode (AGENT_PATH_SHADOW=false)', () => {
  beforeEach(() => {
    process.env.AGENT_PATH_SHADOW = 'false';
  });

  it('runs the full pipeline per student: dossier → plan → apply → deliver', async () => {
    const stats = await runWeeklyAgentPathPass({ userIds: ['u1'] });
    expect(mBuildDossier).toHaveBeenCalledWith('u1');
    expect(mPlan).toHaveBeenCalledTimes(1);
    // the executor owns both the application AND the audit log ({shadow:false})
    expect(mApply).toHaveBeenCalledWith('u1', PLAN, { shadow: false });
    expect(mDeliver).toHaveBeenCalledTimes(1);
    const outcome = mDeliver.mock.calls[0][1];
    expect(outcome.execution).toEqual(EXECUTION);
    expect(outcome.plan.email_subject).toBe(PLAN.email_subject);
    expect(stats).toMatchObject({ processed: 1, planned: 1, applied: 1, delivered: 1, errors: 0, skipped: 0 });
  });

  it('skips students whose path status is paused or dismissed (§11.3) — even on manual runs', async () => {
    mp.agentPathCourse.findUnique.mockResolvedValue({ status: 'dismissed', lastRunAt: null });
    const stats = await runWeeklyAgentPathPass({ userIds: ['u1'] });
    expect(stats.skipped).toBe(1);
    expect(stats.planned).toBe(0);
    expect(mBuildDossier).not.toHaveBeenCalled();
    expect(mApply).not.toHaveBeenCalled();

    mp.agentPathCourse.findUnique.mockResolvedValue({ status: 'paused', lastRunAt: null });
    const stats2 = await runWeeklyAgentPathPass({ userIds: ['u1'] });
    expect(stats2.skipped).toBe(1);
  });

  it('isolates per-student failures — one exploding planner never stops the run', async () => {
    mPlan.mockRejectedValueOnce(new Error('model exploded'));
    const stats = await runWeeklyAgentPathPass({ userIds: ['u1', 'u2'] });
    expect(stats.errors).toBe(1);
    expect(stats.planned).toBe(1);
    expect(stats.processed).toBe(2);
    // the second student still got the full pipeline
    expect(mApply).toHaveBeenCalledTimes(1);
    expect(mApply).toHaveBeenCalledWith('u2', expect.anything(), { shadow: false });
  });

  it('marks the run on AgentPathCourse (lastRunAt) after applying', async () => {
    await runWeeklyAgentPathPass({ userIds: ['u1'] });
    expect(mp.agentPathCourse.upsert).toHaveBeenCalledWith({
      where: { userId: 'u1' },
      update: { lastRunAt: expect.any(Date) },
      create: expect.objectContaining({ userId: 'u1', courseId: EXECUTION.courseId, status: 'active' }),
    });
  });

  it('stamps lastRunAt via updateMany when the apply produced no course', async () => {
    mApply.mockResolvedValue({ ...EXECUTION, courseId: '', created: false });
    await runWeeklyAgentPathPass({ userIds: ['u1'] });
    expect(mp.agentPathCourse.updateMany).toHaveBeenCalledWith({
      where: { userId: 'u1' },
      data: { lastRunAt: expect.any(Date) },
    });
    expect(mp.agentPathCourse.upsert).not.toHaveBeenCalled();
  });

  it('seedOutcomeNote fills last week’s log with what the dossier observed', async () => {
    mp.agentDecisionLog.findFirst.mockResolvedValue({ id: 'prev1', outcomeNote: null });
    await runWeeklyAgentPathPass({ userIds: ['u1'] });
    expect(mp.agentDecisionLog.update).toHaveBeenCalledWith({
      where: { id: 'prev1' },
      data: { outcomeNote: expect.stringContaining('1 quiz(es) since last run') },
    });
    const note = mp.agentDecisionLog.update.mock.calls[0][0].data.outcomeNote as string;
    expect(note).toContain('avg score 60%');
    expect(note).toContain('Fractions');
  });

  it('does not seed an outcome note when there is nothing new observed', async () => {
    mp.agentDecisionLog.findFirst.mockResolvedValue({ id: 'prev1', outcomeNote: null });
    mBuildDossier.mockResolvedValue({ ...DOSSIER, quizEvents: [], tutorSessions: [] });
    await runWeeklyAgentPathPass({ userIds: ['u1'] });
    expect(mp.agentDecisionLog.update).not.toHaveBeenCalled();
  });
});

describe('runWeeklyAgentPathPass — shadow mode (default, rollout §8)', () => {
  it('plans and logs (via the executor) but never applies, delivers, or stamps', async () => {
    const stats = await runWeeklyAgentPathPass({ userIds: ['u1'] });
    // the executor is still called — it owns the shadow decision-log write
    expect(mApply).toHaveBeenCalledWith('u1', PLAN, { shadow: true });
    expect(mDeliver).not.toHaveBeenCalled();
    expect(mp.agentPathCourse.upsert).not.toHaveBeenCalled();
    expect(mp.agentPathCourse.updateMany).not.toHaveBeenCalled();
    expect(stats).toMatchObject({ planned: 1, applied: 0, delivered: 0 });
  });

  it('hands delivery a null execution in shadow (no stub courseId leak)', async () => {
    mDeliver.mockClear();
    await runWeeklyAgentPathPass({ userIds: ['u1'], shadow: true });
    expect(mDeliver).not.toHaveBeenCalled();
  });

  it('opts.shadow=false overrides the shadow env to run live', async () => {
    process.env.AGENT_PATH_SHADOW = 'true';
    const stats = await runWeeklyAgentPathPass({ userIds: ['u1'], shadow: false });
    expect(mApply).toHaveBeenCalledWith('u1', PLAN, { shadow: false });
    expect(mDeliver).toHaveBeenCalledTimes(1);
    expect(stats.applied).toBe(1);
  });

  it('opts.shadow=true overrides AGENT_PATH_SHADOW=false', async () => {
    process.env.AGENT_PATH_SHADOW = 'false';
    const stats = await runWeeklyAgentPathPass({ userIds: ['u1'], shadow: true });
    expect(mApply).toHaveBeenCalledWith('u1', PLAN, { shadow: true });
    expect(mDeliver).not.toHaveBeenCalled();
    expect(stats.applied).toBe(0);
    expect(stats.planned).toBe(1);
  });
});

describe('runWeeklyAgentPathPass — cohort selection + weekly guard', () => {
  beforeEach(() => {
    process.env.AGENT_PATH_SHADOW = 'false';
  });

  it('selects never-reached students first (newest first), then active paths by least-recently-run, capped', async () => {
    const day1 = new Date(Date.now() - 6 * 86_400_000);
    const day3 = new Date(Date.now() - 3 * 86_400_000);
    // candidates are newest-first from the DB
    mp.user.findMany.mockResolvedValue([{ id: 'new1' }, { id: 'new0' }, { id: 'e1' }, { id: 'e2' }, { id: 'gone' }]);
    mp.agentPathCourse.findMany.mockResolvedValue([
      { userId: 'e1', status: 'active', lastRunAt: day3 },
      { userId: 'e2', status: 'active', lastRunAt: day1 },
      { userId: 'gone', status: 'dismissed', lastRunAt: null },
    ]);
    await runWeeklyAgentPathPass();
    const order = mBuildDossier.mock.calls.map((c: unknown[]) => (c[0] as { userId?: string }).userId ?? c[0]);
    expect(order.slice(0, 4)).toEqual(['new1', 'new0', 'e2', 'e1']); // never-reached first, then LRU; 'gone' excluded
    expect(AGENT_PATH_RUN_CAP).toBe(200);
  });

  it('skips students who already ran this agent week (once-per-week cap)', async () => {
    const threeDaysAgo = new Date(Date.now() - 3 * 86_400_000);
    mp.agentPathCourse.findMany.mockResolvedValue([
      { userId: 'u1', status: 'active', lastRunAt: threeDaysAgo },
      { userId: 'u2', status: 'active', lastRunAt: threeDaysAgo },
    ]);
    mp.agentPathCourse.findUnique.mockResolvedValue({ status: 'active', lastRunAt: threeDaysAgo });
    const stats = await runWeeklyAgentPathPass(); // cohort path — guard applies
    expect(stats.skipped).toBe(2);
    expect(mBuildDossier).not.toHaveBeenCalled();
  });

  it('runs students whose last run was more than a week ago', async () => {
    const eightDaysAgo = new Date(Date.now() - 8 * 86_400_000);
    mp.agentPathCourse.findMany.mockResolvedValue([
      { userId: 'u1', status: 'active', lastRunAt: eightDaysAgo },
      { userId: 'u2', status: 'active', lastRunAt: eightDaysAgo },
    ]);
    mp.agentPathCourse.findUnique.mockResolvedValue({ status: 'active', lastRunAt: eightDaysAgo });
    const stats = await runWeeklyAgentPathPass();
    expect(stats.planned).toBe(2);
    expect(stats.skipped).toBe(0);
  });

  it('bypasses ONLY the weekly guard for explicit userIds (debug/manual runs)', async () => {
    mp.agentPathCourse.findUnique.mockResolvedValue({
      status: 'active',
      lastRunAt: new Date(Date.now() - 3_600_000), // ran an hour ago
    });
    const stats = await runWeeklyAgentPathPass({ userIds: ['u1'] });
    expect(stats.planned).toBe(1);
    expect(stats.skipped).toBe(0);
  });
});

describe('shadow helper + cron registration', () => {
  it('isShadowMode: default true, env false → live, explicit arg wins', () => {
    delete process.env.AGENT_PATH_SHADOW;
    expect(isShadowMode()).toBe(true);
    process.env.AGENT_PATH_SHADOW = 'false';
    expect(isShadowMode()).toBe(false);
    process.env.AGENT_PATH_SHADOW = 'False'; // case-insensitive
    expect(isShadowMode()).toBe(false);
    expect(isShadowMode(true)).toBe(true); // explicit wins over env
    expect(isShadowMode(false)).toBe(false);
  });

  it('initAgentPathScheduler registers the Monday 17:00 Africa/Lagos cron exactly once', async () => {
    initAgentPathScheduler();
    initAgentPathScheduler(); // second call is a no-op
    expect(mCronSchedule).toHaveBeenCalledTimes(1);
    expect(mCronSchedule).toHaveBeenCalledWith(AGENT_PATH_CRON, expect.any(Function), { timezone: 'Africa/Lagos' });
    expect(AGENT_PATH_CRON).toBe('0 17 * * 1');
  });
});
