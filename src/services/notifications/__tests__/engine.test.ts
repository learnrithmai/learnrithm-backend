/**
 * engine.ts tests (spec Phase 10/15/17/23/52).
 *
 * Mocks every imported module. Verifies the orchestrator contract:
 *  - Bails when context is null; suppresses everything when prefs disabled.
 *  - Filters via eligibility → hasValidDevice → alreadySentToday (dedup).
 *  - Ranks survivors and sends only the top-N up to the remaining daily quota.
 *  - Quota floor of 1 (a single urgent candidate still escapes even at cap).
 *  - runEngineBatch isolates per-user failures.
 *  - runEngineForUser never throws.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

// ─── mocks ───────────────────────────────────────────────────────────────────

vi.mock('@/services/notifications/learnerProfile', () => ({
  buildNotificationContext: vi.fn(),
}));
vi.mock('@/services/notifications/candidates', () => ({
  generateCandidates: vi.fn(),
}));
vi.mock('@/services/notifications/eligibility', () => ({
  checkEligibility: vi.fn(),
  hasValidDevice: vi.fn(),
  alreadySentToday: vi.fn(),
  computeIdempotencyKey: vi.fn(),
}));
vi.mock('@/services/notifications/ranker', () => ({
  defaultRanker: { rank: vi.fn() },
}));
vi.mock('@/services/notifications/sender', () => ({
  sendCandidate: vi.fn(),
}));

import { buildNotificationContext } from '@/services/notifications/learnerProfile';
import { generateCandidates } from '@/services/notifications/candidates';
import {
  checkEligibility,
  hasValidDevice,
  alreadySentToday,
  computeIdempotencyKey,
} from '@/services/notifications/eligibility';
import { defaultRanker } from '@/services/notifications/ranker';
import { sendCandidate } from '@/services/notifications/sender';
import { runEngineForUser, runEngineBatch } from '@/services/notifications/engine';
import {
  NotificationReason,
  NotificationType,
  StreakStatus,
} from '@/notifications/constants';
import type {
  NotificationCandidate,
  NotificationContext,
  NotificationPreferenceFlags,
} from '@/notifications/types';

// ─── fixtures ────────────────────────────────────────────────────────────────

const mockCtx = buildNotificationContext as unknown as ReturnType<typeof vi.fn>;
const mockGen = generateCandidates as unknown as ReturnType<typeof vi.fn>;
const mockElig = checkEligibility as unknown as ReturnType<typeof vi.fn>;
const mockHasDevice = hasValidDevice as unknown as ReturnType<typeof vi.fn>;
const mockAlready = alreadySentToday as unknown as ReturnType<typeof vi.fn>;
const mockIdem = computeIdempotencyKey as unknown as ReturnType<typeof vi.fn>;
const mockRank = defaultRanker.rank as unknown as ReturnType<typeof vi.fn>;
const mockSend = sendCandidate as unknown as ReturnType<typeof vi.fn>;

const basePrefs: NotificationPreferenceFlags = {
  enabled: true,
  learningReminders: true,
  courseReminders: true,
  quizReminders: true,
  streakReminders: true,
  milestones: true,
  reengagement: true,
  quietHoursEnabled: false,
  quietHoursStart: null,
  quietHoursEnd: null,
  preferredLocalHour: null,
  minHoursBetweenNotifications: 3,
  maxPerDay: 3,
};

function makeCtx(overrides: Partial<NotificationContext> = {}): NotificationContext {
  const { prefs: prefsOverride, ...rest } = overrides;
  return {
    userId: 'u1',
    timezone: 'America/New_York',
    localDate: '2026-08-12',
    localHour: 20,
    now: new Date('2026-08-12T20:00:00Z'),
    currentStreak: 5,
    longestStreak: 10,
    streakStatus: StreakStatus.ACTIVE,
    unfinishedCourseCount: 1,
    unfinishedQuizCount: 0,
    notificationsToday: 0,
    recentNotificationReasons: [],
    prefs: { ...basePrefs, ...(prefsOverride as NotificationPreferenceFlags) },
    ...rest,
  } as NotificationContext;
}

function candidate(id: string, priority: number): NotificationCandidate {
  return {
    type: NotificationType.DAILY_LEARNING,
    reason: NotificationReason.DAILY_LEARNING_HABIT,
    priority,
    title: `title-${id}`,
    body: `body-${id}`,
    scheduledFor: new Date(),
    deepLink: 'learnrithm://home',
    entityId: id,
    entityType: 'course',
  };
}

// Ranker is a pure pass-through that stamps a `score` (= priority) so we can
// assert ordering without depending on the real rule impl.
function rankByPriority(candidates: NotificationCandidate[]) {
  return candidates
    .map((c) => ({ ...c, score: c.priority }))
    .sort((a, b) => b.score - a.score);
}

beforeEach(() => {
  vi.clearAllMocks();
  mockHasDevice.mockResolvedValue(true);
  mockAlready.mockResolvedValue(false);
  mockElig.mockReturnValue({ eligible: true });
  mockSend.mockResolvedValue({ sent: true, logId: 'log-x' });
  mockIdem.mockImplementation((c: NotificationCandidate) => 'idem-' + (c?.entityId ?? 'x'));
  mockCtx.mockResolvedValue(makeCtx());
});

// ─── runEngineForUser ────────────────────────────────────────────────────────

describe('runEngineForUser', () => {
  it('returns 0/0 and skips candidate work when context is null', async () => {
    mockCtx.mockResolvedValue(null);

    const result = await runEngineForUser('u1');

    expect(result).toEqual({ candidates: 0, sent: 0 });
    expect(mockGen).not.toHaveBeenCalled();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('suppresses everything when prefs.enabled is false', async () => {
    mockCtx.mockResolvedValue(makeCtx({ prefs: { enabled: false } as NotificationPreferenceFlags }));

    const result = await runEngineForUser('u1');

    expect(result).toEqual({ candidates: 0, sent: 0 });
    expect(mockGen).not.toHaveBeenCalled();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('returns 0/0 when no candidates are generated', async () => {
    mockGen.mockResolvedValue([]);

    const result = await runEngineForUser('u1');

    expect(result).toEqual({ candidates: 0, sent: 0 });
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('filters by eligibility, device, and dedup; ranks; sends survivors', async () => {
    const cA = candidate('A', 5);
    const cB = candidate('B', 8);
    const cC = candidate('C', 3);
    mockGen.mockResolvedValue([cA, cB, cC]);

    // B fails eligibility; C is a dup of an earlier send today.
    mockElig.mockImplementation((c: NotificationCandidate) =>
      c === cB ? { eligible: false, reason: 'category_disabled' } : { eligible: true }
    );
    mockAlready.mockImplementation((key: string) =>
      key.includes('C') ? Promise.resolve(true) : Promise.resolve(false)
    );
    mockRank.mockImplementation((kept: NotificationCandidate[]) => rankByPriority(kept));

    const result = await runEngineForUser('u1');

    // 3 candidates considered, 2 survivors (A, B-removed, C-dup-removed → only A).
    expect(result).toEqual({ candidates: 3, sent: 1 });
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend.mock.calls[0][0].entityId).toBe('A');
  });

  it('drops a candidate when the user has no valid device', async () => {
    const cA = candidate('A', 5);
    mockGen.mockResolvedValue([cA]);
    mockHasDevice.mockResolvedValue(false);

    const result = await runEngineForUser('u1');

    expect(result).toEqual({ candidates: 1, sent: 0 });
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('caps sends to remaining daily quota (maxPerDay − notificationsToday)', async () => {
    // 3 eligible, ranked survivors; quota allows only 2.
    const cA = candidate('A', 5);
    const cB = candidate('B', 8);
    const cC = candidate('C', 3);
    mockGen.mockResolvedValue([cA, cB, cC]);
    mockRank.mockImplementation((kept: NotificationCandidate[]) => rankByPriority(kept));
    mockCtx.mockResolvedValue(makeCtx({ notificationsToday: 1, prefs: { maxPerDay: 3 } as NotificationPreferenceFlags }));

    const result = await runEngineForUser('u1');

    expect(result.sent).toBe(2);
    expect(mockSend).toHaveBeenCalledTimes(2);
    // Highest-priority first (B=8 before A=5); C=3 dropped by the cap.
    // (Compare by entityId — the ranker mock stamps a `score` onto copies.)
    expect(mockSend.mock.calls[0][0].entityId).toBe('B');
    expect(mockSend.mock.calls[1][0].entityId).toBe('A');
  });

  it('daily cap reached: non-urgent candidates are held, one urgent escapes, cap 0 sends nothing', async () => {
    // Old behavior floored the quota at 1 for EVERYONE — a user who had opted
    // down to maxPerDay 0 still got a daily notification. New contract:
    //   cap reached (>0) → only a single URGENT reason (streak at-risk /
    //   milestone) may fire; cap 0 → nothing at all.
    const cDaily = candidate('A', 9);
    const cUrgent: NotificationCandidate = {
      ...candidate('B', 8),
      type: NotificationType.STREAK_AT_RISK,
      reason: NotificationReason.STREAK_AT_RISK,
    };
    mockGen.mockResolvedValue([cDaily, cUrgent]);
    mockRank.mockImplementation((kept: NotificationCandidate[]) => rankByPriority(kept));
    mockCtx.mockResolvedValue(
      makeCtx({ notificationsToday: 3, prefs: { maxPerDay: 3 } as NotificationPreferenceFlags })
    );

    const result = await runEngineForUser('u1');

    // Only the urgent candidate escapes the exhausted cap.
    expect(result.sent).toBe(1);
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend.mock.calls[0][0].reason).toBe(NotificationReason.STREAK_AT_RISK);

    // Cap of 0 means ZERO — not even urgent.
    mockSend.mockClear();
    mockCtx.mockResolvedValue(
      makeCtx({ notificationsToday: 0, prefs: { maxPerDay: 0 } as NotificationPreferenceFlags })
    );
    const zero = await runEngineForUser('u1');
    expect(zero.sent).toBe(0);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('counts sent by success flag — a failed sendCandidate is not counted', async () => {
    const cA = candidate('A', 5);
    const cB = candidate('B', 8);
    mockGen.mockResolvedValue([cA, cB]);
    mockRank.mockImplementation((kept: NotificationCandidate[]) => rankByPriority(kept));
    mockSend.mockImplementation((c: NotificationCandidate) =>
      c.entityId === 'B'
        ? Promise.resolve({ sent: true, logId: 'L1' })
        : Promise.resolve({ sent: false, logId: 'L2' })
    );

    const result = await runEngineForUser('u1');

    expect(result.sent).toBe(1);
  });

  it('never throws — a thrown sender is swallowed and reported as 0', async () => {
    mockGen.mockResolvedValue([candidate('A', 5)]);
    mockRank.mockImplementation((kept: NotificationCandidate[]) => rankByPriority(kept));
    mockSend.mockRejectedValue(new Error('boom'));

    const result = await runEngineForUser('u1');

    expect(result).toEqual({ candidates: 1, sent: 0 });
  });
});

// ─── runEngineBatch ──────────────────────────────────────────────────────────

describe('runEngineBatch', () => {
  it('returns 0/0 for an empty list', async () => {
    const result = await runEngineBatch([]);
    expect(result).toEqual({ processed: 0, sent: 0 });
  });

  it('aggregates processed + sent across users', async () => {
    const cA = candidate('A', 5);
    mockGen.mockResolvedValue([cA]);
    mockRank.mockImplementation((kept: NotificationCandidate[]) => rankByPriority(kept));

    const result = await runEngineBatch(['u1', 'u2']);

    expect(result.processed).toBe(2);
    expect(result.sent).toBe(2);
  });

  it('isolates a failing user — others still processed', async () => {
    // u1 throws inside runEngineForUser (context build blows up); u2 succeeds.
    mockCtx.mockImplementation((userId: string) =>
      userId === 'u1' ? Promise.reject(new Error('db down for u1')) : Promise.resolve(makeCtx())
    );
    const cA = candidate('A', 5);
    mockGen.mockResolvedValue([cA]);
    mockRank.mockImplementation((kept: NotificationCandidate[]) => rankByPriority(kept));

    const result = await runEngineBatch(['u1', 'u2']);

    // The engine never throws — u1's context-build rejection is caught and
    // yields {0,0}, but it still counts as processed. Isolation = u2 ran fully.
    expect(result.processed).toBe(2);
    expect(result.sent).toBe(1);
    // u2 still ran end-to-end.
    expect(mockSend).toHaveBeenCalled();
  });
});
