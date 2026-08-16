import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/config/db/prisma', () => {
  const m = { assignment: { count: vi.fn() }, user: { findMany: vi.fn() } };
  return { default: m };
});
vi.mock('@/services/mastery/adaptiveEngine', () => ({ generateAdaptiveAssignment: vi.fn() }));
vi.mock('@/utils/streakEngine', () => ({ localHour: () => 8 }));

import prisma from '@/config/db/prisma';
import { generateAdaptiveAssignment } from '@/services/mastery/adaptiveEngine';
import { runForUsers } from '@/services/scheduler/dailyAssignmentGenerator';

const mp = prisma as unknown as { assignment: { count: ReturnType<typeof vi.fn> } };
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
