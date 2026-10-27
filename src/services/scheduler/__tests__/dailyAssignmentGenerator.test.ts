import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/config/db/prisma', () => {
  const m = { assignment: { count: vi.fn() }, user: { findMany: vi.fn() } };
  return { default: m };
});
vi.mock('@/services/mastery/adaptiveEngine', () => ({ generateAdaptiveAssignment: vi.fn() }));
vi.mock('@/utils/chalkLogger', () => ({
  default: { info: vi.fn(), warning: vi.fn(), error: vi.fn(), success: vi.fn() },
}));

import prisma from '@/config/db/prisma';
import { generateAdaptiveAssignment } from '@/services/mastery/adaptiveEngine';
import logger from '@/utils/chalkLogger';
import {
  runDailyAssignmentGenerationForCohort,
  runForUsers,
} from '@/services/scheduler/dailyAssignmentGenerator';

const mp = prisma as unknown as {
  assignment: { count: ReturnType<typeof vi.fn> };
  user: { findMany: ReturnType<typeof vi.fn> };
};
const mg = generateAdaptiveAssignment as unknown as ReturnType<typeof vi.fn>;

beforeEach(() => vi.clearAllMocks());

describe('runForUsers', () => {
  it('generates for users under the load cap', async () => {
    mp.assignment.count.mockResolvedValue(0);
    mg.mockResolvedValue({ created: true });
    const s = await runForUsers(['u1', 'u2']);
    expect(s.processed).toBe(2);
    expect(s.generated).toBe(2);
    expect(s.skipped).toBe(0);
  });

  it('skips users at/above the active-assignment cap (load-aware) and does not call the engine', async () => {
    mp.assignment.count.mockResolvedValue(10);
    const s = await runForUsers(['u1']);
    expect(s.skipped).toBe(1);
    expect(s.generated).toBe(0);
    expect(mg).not.toHaveBeenCalled();
  });

  it('counts an error when the engine throws (one failure does not stop the batch)', async () => {
    mp.assignment.count.mockResolvedValue(0);
    mg.mockRejectedValue(new Error('boom'));
    const s = await runForUsers(['u1']);
    expect(s.errors).toBe(1);
  });

  it('counts skipped when the engine returns created:false (already generated today)', async () => {
    mp.assignment.count.mockResolvedValue(0);
    mg.mockResolvedValue({ created: false });
    const s = await runForUsers(['u1']);
    expect(s.skipped).toBe(1);
    expect(s.generated).toBe(0);
  });
});

describe('runDailyAssignmentGenerationForCohort', () => {
  it('walks ALL users in cursor pages and sums page stats (no hour-window / take-cap filtering)', async () => {
    // Page 1: u1 (generated), u2 (skipped) — Page 2: u3 (error) — Page 3: empty (stop)
    mp.user.findMany.mockImplementation(({ cursor }: { cursor?: { id: string } }) => {
      if (!cursor) return Promise.resolve([{ id: 'u1' }, { id: 'u2' }]);
      if (cursor.id === 'u2') return Promise.resolve([{ id: 'u3' }]);
      return Promise.resolve([]);
    });
    mp.assignment.count.mockResolvedValue(0);
    mg.mockImplementation((userId: string) =>
      userId === 'u3' ? Promise.reject(new Error('llm down')) : Promise.resolve({ created: true })
    );

    const s = await runDailyAssignmentGenerationForCohort();

    expect(mp.user.findMany).toHaveBeenCalledTimes(3);
    // Second page call must resume from the last id of page 1
    expect(mp.user.findMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ cursor: { id: 'u2' }, skip: 1 }),
    );
    expect(s.processed).toBe(3);
    expect(s.generated).toBe(2);
    expect(s.errors).toBe(1);
  });

  it('stops immediately for an empty user base', async () => {
    mp.user.findMany.mockResolvedValue([]);
    const s = await runDailyAssignmentGenerationForCohort();
    expect(mp.user.findMany).toHaveBeenCalledTimes(1);
    expect(s.processed).toBe(0);
  });

  it('warns loudly when a full run produces zero assignments for a non-empty cohort', async () => {
    // dd test-fix: this mock MUST honor the cursor-pagination contract —
    // once the walker cursors at u1, the next page is everything AFTER u1
    // (i.e. []). The previous mockResolvedValue([{id:'u1'}]) re-returned the
    // same row for the cursor-at-u1 page, which no real DB can do, so the
    // service's pagination loop never terminated and the vi.fn call log grew
    // until the worker heap-OOM'd (this silently killed whole runs with
    // ERR_IPC_CHANNEL_CLOSED).
    mp.user.findMany.mockImplementation(({ cursor }: { cursor?: { id: string } }) =>
      Promise.resolve(cursor ? [] : [{ id: 'u1' }])
    );
    mp.assignment.count.mockResolvedValue(0);
    mg.mockResolvedValue({ created: false }); // engine silently skips everyone

    const s = await runDailyAssignmentGenerationForCohort();

    expect(s.generated).toBe(0);
    expect(s.skipped).toBe(1);
    expect(logger.warning).toHaveBeenCalledWith(
      'DailyAssignments',
      expect.stringContaining('generated 0 assignments'),
    );
  });
});
