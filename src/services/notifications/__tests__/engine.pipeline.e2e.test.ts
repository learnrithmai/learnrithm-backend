/**
 * Engine pipeline — END-TO-END integration (spec Phase 10/15/17/23/52 + 47).
 *
 * TRUE integration: the REAL `runEngineForUser` runs, and with it the real
 * learnerProfile → candidates → eligibility → ranker → sender stages. Only the
 * EXTERNAL boundaries are mocked — prisma, expoNotificationService,
 * deviceService, activityService — so the full decision pipeline exercises
 * exactly as it does in production. No stage module is replaced.
 *
 * The prisma mock surface mirrors learnerProfile.test.ts and extends it with
 * the sender's create/update + eligibility's device.findFirst /
 * notificationLog.findFirst, since those now run for real inside the engine.
 *
 * Coverage (spec Phase 47 edge cases):
 *  - happy path: streak AT_RISK + unfinished course → generate → rank → send
 *    top-N → NotificationLog QUEUED→SENT, correct Expo payload, Learnrithm voice.
 *  - quiet hours suppress (clean, no throw).
 *  - daily cap reached (documents real eligibility-first behavior — see test).
 *  - idempotency dedup (sent row → that candidate skipped).
 *  - no device + no token → ctx null → {0,0}.
 *  - multi-candidate ranking with cap=1 (streak-at-risk outranks daily).
 *  - invalid-device pruning (markDeviceInvalid called).
 *  - never throws (sendToDevices rejects → clean return).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

// ─── external boundary mocks ─────────────────────────────────────────────────
// The full prisma surface the real pipeline touches across all five stages.
vi.mock('@/config/db/prisma', () => {
  const mock = {
    user: { findUnique: vi.fn() },
    userProgress: { findUnique: vi.fn() },
    userCourse: { findFirst: vi.fn(), count: vi.fn(), findMany: vi.fn() },
    userActivityEvent: { findFirst: vi.fn() },
    subtopicCompletion: { count: vi.fn() },
    xpEvent: { groupBy: vi.fn(), aggregate: vi.fn() },
    quizResult: { count: vi.fn(), findFirst: vi.fn() },
    course: { findUnique: vi.fn() },
    device: { count: vi.fn(), findFirst: vi.fn() },
    notificationLog: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
      count: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
  };
  return { default: mock };
});

vi.mock('@/services/expoNotificationService', () => ({
  sendToDevices: vi.fn(),
  fetchReceipts: vi.fn(),
}));

vi.mock('@/services/deviceService', () => ({
  getActiveDevices: vi.fn(),
  markDeviceInvalid: vi.fn(),
  getNotificationPreference: vi.fn(),
}));

vi.mock('@/services/activityService', () => ({
  recordEvent: vi.fn(),
  lastLearningAt: vi.fn(),
  preferredLearningHour: vi.fn(),
  countNotificationsToday: vi.fn(),
}));

import prisma from '@/config/db/prisma';
import { sendToDevices } from '@/services/expoNotificationService';
import * as deviceService from '@/services/deviceService';
import {
  lastLearningAt,
  preferredLearningHour,
  countNotificationsToday,
  recordEvent,
} from '@/services/activityService';
// REAL engine + stage modules — intentionally NOT mocked.
import { runEngineForUser } from '@/services/notifications/engine';
import {
  NotificationReason,
  NotificationStatus,
  NotificationType,
} from '@/notifications/constants';

// ─── typed mock handles ──────────────────────────────────────────────────────

const mp = prisma as unknown as {
  user: { findUnique: ReturnType<typeof vi.fn> };
  userProgress: { findUnique: ReturnType<typeof vi.fn> };
  userCourse: { findFirst: ReturnType<typeof vi.fn>; count: ReturnType<typeof vi.fn> };
  quizResult: { count: ReturnType<typeof vi.fn>; findFirst: ReturnType<typeof vi.fn> };
  course: { findUnique: ReturnType<typeof vi.fn> };
  device: { count: ReturnType<typeof vi.fn>; findFirst: ReturnType<typeof vi.fn> };
  notificationLog: {
    findMany: ReturnType<typeof vi.fn>;
    findFirst: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
  };
};
const mockSend = sendToDevices as unknown as ReturnType<typeof vi.fn>;
const mockGetDevices = deviceService.getActiveDevices as unknown as ReturnType<typeof vi.fn>;
const mockMarkInvalid = deviceService.markDeviceInvalid as unknown as ReturnType<typeof vi.fn>;
const mockGetPrefs = deviceService.getNotificationPreference as unknown as ReturnType<typeof vi.fn>;
const mockLastLearning = lastLearningAt as unknown as ReturnType<typeof vi.fn>;
const mockPreferredHour = preferredLearningHour as unknown as ReturnType<typeof vi.fn>;
const mockCountToday = countNotificationsToday as unknown as ReturnType<typeof vi.fn>;
const mockRecord = recordEvent as unknown as ReturnType<typeof vi.fn>;

// ─── fixtures ─────────────────────────────────────────────────────────────────

const USER_ID = 'u1';
// 19:00 UTC → 20:00 local in Africa/Lagos (UTC+1, no DST in August). localHour
// 20 lands AT the streak-at-risk evening window (≥ streakAtRiskLocalHour=20)
// and qualifies for the ranker's late-day urgency boost (localHour ≥ 18,
// currentStreak ≥ 7), so the STREAK_AT_RISK candidate scores highest.
const NOW = new Date('2026-08-12T19:00:00Z');
const LAST_LEARNING = new Date('2026-08-10T10:00:00Z'); // 2 local days ago → AT_RISK
const COURSE_ACCESSED = new Date('2026-08-07T10:00:00Z'); // 5d ago → past continuation min (2d)

/** Default prefs every test starts from; override per-test via mockGetPrefs. */
function defaultPrefs() {
  return {
    enabled: true,
    learningReminders: true,
    courseReminders: true,
    quizReminders: true,
    streakReminders: true,
    milestones: true,
    reengagement: true,
    quietHoursEnabled: false,
    quietHoursStart: null as number | null,
    quietHoursEnd: null as number | null,
    preferredLocalHour: null as number | null,
    minHoursBetweenNotifications: 3,
    maxPerDay: 3,
  };
}

/** Configure the mocks to the happy-path AT_RISK + unfinished-course fixture. */
function applyDefaults() {
  mp.user.findUnique.mockResolvedValue({
    timezone: 'Africa/Lagos',
    expoPushToken: 'ExponentPushToken[legacy-aaa]',
  });
  mp.userProgress.findUnique.mockResolvedValue({
    currentStreak: 46,
    maxStreak: 60,
    lastActive: LAST_LEARNING,
    streakFreezeCount: 0,
    streakBrokenAt: null,
  });
  // Same shape satisfies both learnerProfile (select courseId) and
  // courseContinuationCandidate (select id/courseId/lastAccessed/progress).
  mp.userCourse.findFirst.mockResolvedValue({
    id: 'uc1',
    courseId: 'course-algebra',
    lastAccessed: COURSE_ACCESSED,
    progress: 0.4,
  });
  mp.userCourse.count.mockResolvedValue(1);
  // Comeback rules (course rule fires: idle 5d, no nudge in 3d).
  const anyMp = prisma as any;
  anyMp.userCourse.findMany.mockResolvedValue([{ courseId: 'course-algebra' }]);
  anyMp.userActivityEvent.findFirst.mockResolvedValue(null);
  anyMp.subtopicCompletion.count.mockResolvedValue(2);
  anyMp.xpEvent.groupBy.mockResolvedValue([]);
  anyMp.xpEvent.aggregate.mockResolvedValue({ _sum: { amount: 0n } });
  anyMp.notificationLog.count.mockResolvedValue(0);
  mp.quizResult.count.mockResolvedValue(0);
  mp.quizResult.findFirst.mockResolvedValue(null); // no abandoned quiz
  mp.course.findUnique.mockResolvedValue({ title: 'Algebra 101', mainTopic: 'Math' });
  mp.device.count.mockResolvedValue(0); // legacy expoPushToken covers push channel
  mp.device.findFirst.mockResolvedValue(null);
  mp.notificationLog.findMany.mockResolvedValue([
    { reason: 'DAILY_LEARNING_HABIT', createdAt: new Date('2026-08-11T09:00:00Z') },
  ]);
  mp.notificationLog.findFirst.mockResolvedValue(null); // no dedup hits
  // Distinct log ids per create so we can trace each candidate's lifecycle.
  let n = 0;
  mp.notificationLog.create.mockImplementation(() => {
    n += 1;
    return Promise.resolve({ id: `log-${n}` });
  });
  mp.notificationLog.update.mockResolvedValue({});
  mockLastLearning.mockResolvedValue(LAST_LEARNING);
  mockPreferredHour.mockResolvedValue(null);
  mockCountToday.mockResolvedValue(0);
  mockGetPrefs.mockResolvedValue(defaultPrefs());
  mockGetDevices.mockResolvedValue([
    { id: 'd1', pushToken: 'ExponentPushToken[dev1]' },
  ]);
  mockSend.mockResolvedValue({
    results: [{ success: true, providerTicketId: 'ticket-1' }],
  });
  mockMarkInvalid.mockResolvedValue(undefined);
  mockRecord.mockResolvedValue(undefined);
}

beforeEach(() => {
  vi.clearAllMocks();
  applyDefaults();
});

/** Pull the `type` field from the data payload of each send call, in order. */
function sentTypes(): string[] {
  return mockSend.mock.calls.map((c) => c[3].type as string);
}

// ─── happy path ──────────────────────────────────────────────────────────────

describe('runEngineForUser — happy path (full pipeline)', () => {
  it('generates candidates, ranks, sends the top slice, and logs QUEUED→SENT', async () => {
    const result = await runEngineForUser(USER_ID, NOW);

    // 4 candidates generated (streak-at-risk, daily, course-continuation,
    // reengagement). Milestone skipped (46 is not a milestone); abandoned-quiz
    // skipped (no QuizResult). Daily cap allows 3; ranker drops reengagement.
    expect(result).toEqual({ candidates: 4, sent: 3 });
    expect(mockSend).toHaveBeenCalledTimes(3);

    // Ranking order by score: streak(11) > course(7) > daily(3) > reengagement(3,
    // lower base priority). First send is the streak candidate.
    const firstData = mockSend.mock.calls[0][3] as Record<string, string>;
    expect(firstData.type).toBe(NotificationType.STREAK_AT_RISK);
    expect(firstData.destination).toBe('streak'); // scheme stripped
    expect(firstData.notificationId).toBe('log-1'); // log row id flows into payload
    expect(firstData.entityType).toBe('streak');
    expect(firstData.reason).toBe(NotificationReason.STREAK_AT_RISK);
    expect(firstData.templateId).toBe('streak.at_risk#0');
    // No typed entity id derived for entityType 'streak' (no mapping).
    expect(firstData.courseId).toBeUndefined();
    expect(firstData.quizId).toBeUndefined();

    // Tokens are positional and match the active-device list.
    expect(mockSend.mock.calls[0][0]).toEqual(['ExponentPushToken[dev1]']);
  });

  it('renders the streak candidate with Learnrithm-voice copy (not Gen-Z)', async () => {
    await runEngineForUser(USER_ID, NOW);

    // pickVariant rotates per user per local day (seeded by userId + date).
    // Whatever variant lands, streak=46 copy must mention the streak and
    // stay short and calm.
    const title = mockSend.mock.calls[0][1] as string;
    const body = mockSend.mock.calls[0][2] as string;
    expect(`${title} ${body}`).toMatch(/46/);
    expect(body.length).toBeLessThan(160);

    // Learnrithm voice rule: no all-caps shouting, no exclamation spam.
    expect(title).not.toMatch(/!$/);
    expect(body).not.toMatch(/!!/);
    // Guard against Gen-Z / Duolingo-style slang leaking into copy.
    const lower = `${title} ${body}`.toLowerCase();
    for (const term of ['bestie', 'slay', 'vibes', 'lit', 'rn', 'emoji']) {
      expect(lower).not.toContain(term);
    }
  });

  it('creates a QUEUED log up-front, then transitions it to SENT after send', async () => {
    await runEngineForUser(USER_ID, NOW);

    // First create = highest-ranked candidate (streak).
    const createArg = mp.notificationLog.create.mock.calls[0][0];
    expect(createArg.data).toMatchObject({
      userId: USER_ID,
      type: NotificationType.STREAK_AT_RISK,
      reason: NotificationReason.STREAK_AT_RISK,
      status: NotificationStatus.QUEUED,
      idempotencyKey: 'u1:STREAK_AT_RISK:2026-08-12:none',
      entityId: null,
      entityType: 'streak',
    });

    // The streak candidate's log (log-1) was flipped to SENT with the ticket.
    const sentUpdate = mp.notificationLog.update.mock.calls
      .map((c) => c[0])
      .find((u) => u.where.id === 'log-1' && u.data.status === NotificationStatus.SENT);
    expect(sentUpdate).toBeDefined();
    expect(sentUpdate.data.provider).toBe('expo');
    expect(sentUpdate.data.providerTicketId).toBe('ticket-1');
    expect(sentUpdate.data.sentAt).toBeInstanceOf(Date);
  });

  it('records a NOTIFICATION_SENT activity event for each send (fire-and-forget)', async () => {
    await runEngineForUser(USER_ID, NOW);

    expect(mockRecord).toHaveBeenCalledTimes(3);
    for (const call of mockRecord.mock.calls) {
      const input = call[0];
      expect(input.userId).toBe(USER_ID);
      expect(input.eventType).toBe('NOTIFICATION_SENT');
      expect(typeof input.metadata.notificationId).toBe('string');
      expect(input.metadata.sent).toBe(true);
    }
  });
});

// ─── quiet hours ──────────────────────────────────────────────────────────────

describe('runEngineForUser — quiet hours suppress', () => {
  it('sends nothing when ctx.localHour is inside the quiet window (no throw)', async () => {
    // localHour is 20; an 18–23 evening window covers it.
    mockGetPrefs.mockResolvedValue({
      ...defaultPrefs(),
      quietHoursEnabled: true,
      quietHoursStart: 18,
      quietHoursEnd: 23,
    });

    const result = await runEngineForUser(USER_ID, NOW);

    // Candidates are still generated (count returned), but every one fails the
    // quiet-hours eligibility gate → eligible list empty → no sends, no log writes.
    expect(result).toEqual({ candidates: 4, sent: 0 });
    expect(mockSend).not.toHaveBeenCalled();
    expect(mp.notificationLog.create).not.toHaveBeenCalled();
  });
});

// ─── daily cap ────────────────────────────────────────────────────────────────

describe('runEngineForUser — daily cap reached', () => {
  it('daily cap suppresses non-urgent candidates but the urgent STREAK_AT_RISK escapes', async () => {
    // notificationsToday == maxPerDay == 3 → daily_cap branch in checkEligibility.
    // STREAK_AT_RISK is URGENT (exempt from the soft daily-cap + min-spacing gates)
    // so the last-chance nudge still fires; the other (non-urgent) candidates are
    // suppressed. This is the spec's intended "urgent escape" — it now works.
    mockCountToday.mockResolvedValue(3);
    mockGetPrefs.mockResolvedValue({ ...defaultPrefs(), maxPerDay: 3 });

    const result = await runEngineForUser(USER_ID, NOW);

    expect(result).toEqual({ candidates: 4, sent: 1 });
    expect(mockSend).toHaveBeenCalledTimes(1);
    // mockSend is sendToDevices(tokens, title, body, data) — the survivor's
    // reason lives in the data payload (arg index 3), not the tokens array.
    expect(mockSend.mock.calls[0][3].reason).toBe(NotificationReason.STREAK_AT_RISK);
    expect(mp.notificationLog.create).toHaveBeenCalledTimes(1);
  });
});

// ─── idempotency / dedup ──────────────────────────────────────────────────────

describe('runEngineForUser — dedup', () => {
  it('skips a candidate whose idempotencyKey already has a sent row, sends the rest', async () => {
    // Pretend the streak candidate already fired today. The key is
    // `u1:STREAK_AT_RISK:2026-08-12:none` (streak candidate has no entityId).
    mp.notificationLog.findFirst.mockImplementation((args) => {
      const key = (args?.where?.idempotencyKey ?? '') as string;
      return Promise.resolve(
        key.includes('STREAK_AT_RISK') ? { id: 'existing-log' } : null
      );
    });

    const result = await runEngineForUser(USER_ID, NOW);

    // All 4 candidates generated; streak deduped → 3 survivors; only one
    // re-engagement push per day (course beats the ladder) → 2 sent
    // (course-continuation, daily). None is the streak.
    expect(result).toEqual({ candidates: 4, sent: 2 });
    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(sentTypes()).not.toContain(NotificationType.STREAK_AT_RISK);
    expect(sentTypes()).toContain(NotificationType.COURSE_CONTINUATION);
    expect(sentTypes()).toContain(NotificationType.DAILY_LEARNING);
  });
});

// ─── no device / no token ────────────────────────────────────────────────────

describe('runEngineForUser — no reachable device', () => {
  it('returns {0,0} and sends nothing when there is no token and no active device', async () => {
    mp.user.findUnique.mockResolvedValue({ timezone: 'Africa/Lagos', expoPushToken: null });
    mp.device.count.mockResolvedValue(0); // no active Device row either

    const result = await runEngineForUser(USER_ID, NOW);

    // buildNotificationContext returns null at the push-token gate, so the
    // engine short-circuits before candidate generation.
    expect(result).toEqual({ candidates: 0, sent: 0 });
    expect(mockSend).not.toHaveBeenCalled();
    expect(mp.notificationLog.create).not.toHaveBeenCalled();
  });
});

// ─── multi-candidate ranking (cap = 1) ───────────────────────────────────────

describe('runEngineForUser — multi-candidate ranking', () => {
  it('with cap=1 sends ONLY the streak-at-risk candidate (outranks daily)', async () => {
    mockGetPrefs.mockResolvedValue({ ...defaultPrefs(), maxPerDay: 1 });

    const result = await runEngineForUser(USER_ID, NOW);

    // 4 candidates generated, all eligible (notificationsToday 0 < maxPerDay
    // 1). Ranker scores streak highest (base 8 + 3 late-day-big-streak boost);
    // remaining quota = max(1, 1-0) = 1 → only streak escapes the slice.
    expect(result).toEqual({ candidates: 4, sent: 1 });
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(sentTypes()).toEqual([NotificationType.STREAK_AT_RISK]);

    // And the daily-learning candidate (priority 4, +1 course, -2 reason-repeat
    // = score 3) is NOT the one sent even though it generated.
    const data = mockSend.mock.calls[0][3] as Record<string, string>;
    expect(data.destination).toBe('streak');
  });
});

// ─── invalid-device pruning ───────────────────────────────────────────────────

describe('runEngineForUser — invalid device pruning', () => {
  it('calls deviceService.markDeviceInvalid for each result flagged invalidDevice', async () => {
    // Two devices; Expo reports the first as DeviceNotRegistered but the second
    // succeeds, so the send still counts as delivered.
    mockGetDevices.mockResolvedValue([
      { id: 'dev-stale', pushToken: 'tok-stale' },
      { id: 'dev-good', pushToken: 'tok-good' },
    ]);
    mockSend.mockResolvedValue({
      results: [
        { success: false, invalidDevice: true, errorMessage: 'DeviceNotRegistered' },
        { success: true, providerTicketId: 'ticket-good' },
      ],
    });

    const result = await runEngineForUser(USER_ID, NOW);

    // 3 sends happened; for the FIRST (streak) send, the stale device was
    // pruned. Only dev-stale is marked invalid (results are positional).
    expect(result.sent).toBe(3);
    expect(mockMarkInvalid).toHaveBeenCalledWith('dev-stale', 'expo_invalid');
    expect(mockMarkInvalid).not.toHaveBeenCalledWith('dev-good', expect.anything());
  });
});

// ─── never throws ────────────────────────────────────────────────────────────

describe('runEngineForUser — resilience', () => {
  it('returns cleanly when sendToDevices rejects (no unhandled rejection)', async () => {
    mockSend.mockRejectedValue(new Error('expo 500'));

    // Awaiting must not throw — the sender swallows internally and the engine
    // has defense-in-depth around sendCandidate. Every candidate still
    // counts as "considered" (candidates: 4) but none as sent.
    const result = await runEngineForUser(USER_ID, NOW);

    expect(result).toEqual({ candidates: 4, sent: 0 });
    // sendToDevices was attempted for each candidate in the send slice.
    expect(mockSend).toHaveBeenCalledTimes(3);
  });
});
