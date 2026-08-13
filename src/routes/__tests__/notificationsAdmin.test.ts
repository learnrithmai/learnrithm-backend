/**
 * Tests for the admin/debug notification surface (spec Phase 49 / 50).
 *
 * Two load-bearing invariants:
 *   1. buildDebugProfile leaks NO PII — device select excludes pushToken,
 *      log select excludes body, and no email/token appears in the output.
 *   2. triggerSelfTest notifies the authenticated user ONLY — it is called
 *      with req.user.id and never a foreign userId sourced from the body.
 *
 * Sibling modules (learnerProfile, engine, notificationRouter) and prisma are
 * mocked at the boundary so these tests run without those services live.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import express, { Request, Response, NextFunction } from 'express';
import request from 'supertest';

// ─── Hoisted mocks (factories run before the SUT imports resolve) ────────────
const mocks = vi.hoisted(() => ({
  buildNotificationContext: vi.fn(),
  runEngineForUser: vi.fn(),
  sendNotification: vi.fn(),
  deviceFindMany: vi.fn(),
  logFindMany: vi.fn(),
  activityFindMany: vi.fn(),
  preferenceUpsert: vi.fn()
}));

vi.mock('@/services/notifications/learnerProfile', () => ({
  buildNotificationContext: mocks.buildNotificationContext
}));
vi.mock('@/services/notifications/engine', () => ({
  runEngineForUser: mocks.runEngineForUser
}));
vi.mock('@/services/notificationRouter', () => ({
  sendNotification: mocks.sendNotification,
  NotificationType: {
    COURSE_READY: 'course_ready',
    QUIZ_READY: 'quiz_ready',
    STREAK_REMINDER: 'streak_reminder',
    STREAK_MILESTONE: 'streak_milestone',
    LIMIT_WARNING: 'limit_warning',
    LIMIT_REACHED: 'limit_reached',
    WELCOME_PRO: 'welcome_pro',
    MARKETING_CAMPAIGN: 'marketing_campaign'
  }
}));
vi.mock('@/config/db/prisma', () => ({
  default: {
    device: { findMany: mocks.deviceFindMany },
    notificationLog: { findMany: mocks.logFindMany },
    userActivityEvent: { findMany: mocks.activityFindMany },
    notificationPreference: { upsert: mocks.preferenceUpsert }
  }
}));

import {
  buildDebugProfile,
  triggerSelfTest,
  isKnownNotificationType
} from '@/services/notifications/adminProfile';
import notificationsAdminRouter from '@/routes/api/v2/notificationsAdmin';
import { NotificationType } from '@/services/notificationRouter';

// ─── Helpers ────────────────────────────────────────────────────────────────

/** A representative NotificationContext-shaped object (no PII fields exist). */
function fakeCtx() {
  return {
    userId: 'SELF',
    timezone: 'America/New_York',
    localDate: '2026-08-12',
    localHour: 9,
    now: new Date('2026-08-12T13:00:00Z'),
    currentStreak: 7,
    longestStreak: 12,
    streakStatus: 'ACTIVE',
    lastLearningAt: new Date('2026-08-11T13:00:00Z'),
    unfinishedCourseCount: 1,
    unfinishedQuizCount: 0,
    notificationsToday: 1,
    lastNotificationAt: new Date('2026-08-12T13:00:00Z'),
    recentNotificationReasons: ['DAILY_LEARNING_HABIT'],
    prefs: {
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
      preferredLocalHour: 9,
      minHoursBetweenNotifications: 3,
      maxPerDay: 3
    }
  };
}

/** Build an express app that pre-authenticates as `authedUserId`. */
function buildApp(authedUserId: string) {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    (req as unknown as { user: { id: string } }).user = { id: authedUserId };
    next();
  });
  app.use('/notifications/admin', notificationsAdminRouter);
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.buildNotificationContext.mockResolvedValue(fakeCtx());
  // Engine candidates carry their own type strings (notifications/constants
  // superset) — opaque to extractNextScheduled, which only inspects .scheduledFor.
  mocks.runEngineForUser.mockResolvedValue([
    { type: 'daily_learning', scheduledFor: new Date('2026-08-12T14:00:00Z') }
  ]);
  mocks.deviceFindMany.mockResolvedValue([
    { platform: 'ios', appVersion: '1.2.3', lastSeenAt: new Date() }
  ]);
  mocks.logFindMany.mockResolvedValue([
    { type: 'daily_learning', reason: 'DAILY_LEARNING_HABIT', status: 'sent', createdAt: new Date() }
  ]);
  mocks.activityFindMany.mockResolvedValue([
    { eventType: 'APP_OPENED', occurredAt: new Date() }
  ]);
  mocks.preferenceUpsert.mockResolvedValue({ userId: 'SELF', enabled: true });
  mocks.sendNotification.mockResolvedValue({ success: true, service: 'expo' });
});

// ─── buildDebugProfile: PII / field-shape invariants ────────────────────────

describe('buildDebugProfile — PII safety', () => {
  it('does NOT request pushToken from Device', async () => {
    await buildDebugProfile('SELF');
    const arg = mocks.deviceFindMany.mock.calls[0][0] as { select: Record<string, boolean>; where: unknown };
    expect(arg.select).not.toHaveProperty('pushToken');
    expect(arg.where).toEqual({ userId: 'SELF', isActive: true });
  });

  it('does NOT request body from NotificationLog', async () => {
    await buildDebugProfile('SELF');
    const arg = mocks.logFindMany.mock.calls[0][0] as { select: Record<string, boolean>; take: number };
    expect(arg.select).not.toHaveProperty('body');
    expect(arg.take).toBe(10);
  });

  it('serialized output contains no token or email fields', async () => {
    const profile = (await buildDebugProfile('SELF')) as Record<string, unknown>;
    const json = JSON.stringify(profile);
    expect(json).not.toContain('pushToken');
    expect(json).not.toContain('expoPushToken');
    expect(json).not.toContain('email');
    expect(profile).toHaveProperty('context');
    expect(profile).toHaveProperty('devices');
    expect(profile).toHaveProperty('nextScheduled');
    expect(profile).toHaveProperty('recentLogs');
    expect(profile).toHaveProperty('recentActivity');
  });

  it('keeps the safe context fields the spec requires', async () => {
    const profile = (await buildDebugProfile('SELF')) as {
      context: Record<string, unknown>;
    };
    expect(profile.context).toMatchObject({
      currentStreak: 7,
      localHour: 9,
      timezone: 'America/New_York',
      notificationsToday: 1,
      recentNotificationReasons: ['DAILY_LEARNING_HABIT']
    });
    expect(profile.context).toHaveProperty('prefs');
  });

  it('degrades gracefully when buildNotificationContext throws', async () => {
    mocks.buildNotificationContext.mockRejectedValueOnce(new Error('boom'));
    const profile = (await buildDebugProfile('SELF')) as {
      context: { error?: string };
      nextScheduled: unknown;
    };
    expect(profile.context.error).toContain('context_unavailable');
    // other sections still populate
    expect(mocks.deviceFindMany).toHaveBeenCalled();
  });

  it('degrades gracefully when runEngineForUser throws', async () => {
    mocks.runEngineForUser.mockRejectedValueOnce(new Error('boom'));
    const profile = (await buildDebugProfile('SELF')) as {
      nextScheduled: { type: unknown; scheduledFor: unknown; error?: string };
    };
    expect(profile.nextScheduled.error).toContain('engine_unavailable');
    expect(profile.nextScheduled.scheduledFor).toBeNull();
  });

  it('extracts the earliest scheduledFor across engine candidates', async () => {
    const earliest = new Date('2026-08-12T09:00:00Z');
    const later = new Date('2026-08-12T21:00:00Z');
    mocks.runEngineForUser.mockResolvedValueOnce([
      { type: 'streak_at_risk', scheduledFor: later },
      { type: 'daily_learning', scheduledFor: earliest }
    ]);
    const profile = (await buildDebugProfile('SELF')) as {
      nextScheduled: { type: string | null; scheduledFor: string };
    };
    expect(profile.nextScheduled.type).toBe('daily_learning');
    expect(new Date(profile.nextScheduled.scheduledFor).toISOString()).toBe(earliest.toISOString());
  });

  it('handles a { candidates: [] } engine envelope', async () => {
    mocks.runEngineForUser.mockResolvedValueOnce({
      candidates: [{ type: 'reengagement', scheduledFor: new Date('2026-08-13T12:00:00Z') }]
    });
    const profile = (await buildDebugProfile('SELF')) as {
      nextScheduled: { type: string | null };
    };
    expect(profile.nextScheduled.type).toBe('reengagement');
  });
});

// ─── triggerSelfTest ────────────────────────────────────────────────────────

describe('triggerSelfTest', () => {
  it('rejects an unknown type', async () => {
    await expect(
      triggerSelfTest('SELF', 'bogus_type' as NotificationType)
    ).rejects.toThrow(/Unknown notification type/);
    expect(mocks.sendNotification).not.toHaveBeenCalled();
  });

  it('sends to the userId it was given, with [Test] prefix + test data flag', async () => {
    const res = await triggerSelfTest('SELF', NotificationType.COURSE_READY);
    expect(res).toEqual({ success: true });
    expect(mocks.sendNotification).toHaveBeenCalledTimes(1);
    const [type, userId, title, _body, data] = mocks.sendNotification.mock.calls[0];
    expect(type).toBe('course_ready');
    expect(userId).toBe('SELF');
    expect(title).toBe('[Test] Your course is ready');
    expect(data).toMatchObject({ test: true, testType: 'course_ready', source: 'self_test' });
  });

  it('isKnownNotificationType guards arbitrary input', () => {
    expect(isKnownNotificationType('course_ready')).toBe(true);
    expect(isKnownNotificationType(null)).toBe(false);
    expect(isKnownNotificationType(42)).toBe(false);
    expect(isKnownNotificationType('not_a_type')).toBe(false);
  });
});

// ─── Route: POST /test only ever notifies req.user.id ───────────────────────

describe('POST /notifications/admin/test — self-only invariant', () => {
  it('uses req.user.id and IGNORES a foreign userId in the body', async () => {
    const app = buildApp('SELF');
    const res = await request(app)
      .post('/notifications/admin/test')
      .send({ type: 'course_ready', userId: 'FOREIGN_TARGET' }); // attempt to redirect

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true });
    expect(mocks.sendNotification).toHaveBeenCalledTimes(1);
    const [, recipient] = mocks.sendNotification.mock.calls[0];
    expect(recipient).toBe('SELF');
    expect(recipient).not.toBe('FOREIGN_TARGET');
  });

  it('returns 400 + the allowed list for an unknown type', async () => {
    const app = buildApp('SELF');
    const res = await request(app)
      .post('/notifications/admin/test')
      .send({ type: 'bogus' });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Invalid or missing "type"/);
    expect(Array.isArray(res.body.allowed)).toBe(true);
    expect(mocks.sendNotification).not.toHaveBeenCalled();
  });

  it('returns 400 when type is missing entirely', async () => {
    const app = buildApp('SELF');
    const res = await request(app).post('/notifications/admin/test').send({});
    expect(res.status).toBe(400);
  });
});

// ─── Route: GET /log ─────────────────────────────────────────────────────────

describe('GET /notifications/admin/log', () => {
  it('scopes to req.user.id and clamps limit to 50', async () => {
    const app = buildApp('SELF');
    const res = await request(app).get('/notifications/admin/log?limit=9999');
    expect(res.status).toBe(200);
    expect(res.body.limit).toBe(50);
    const arg = mocks.logFindMany.mock.calls[0][0] as { where: { userId: string }; take: number };
    expect(arg.where.userId).toBe('SELF');
    expect(arg.take).toBe(50);
  });

  it('applies a status filter when provided', async () => {
    const app = buildApp('SELF');
    await request(app).get('/notifications/admin/log?status=opened');
    const arg = mocks.logFindMany.mock.calls[0][0] as { where: { userId: string; status?: string } };
    expect(arg.where.status).toBe('opened');
  });

  it('defaults limit to 20 and omits body from select', async () => {
    const app = buildApp('SELF');
    await request(app).get('/notifications/admin/log');
    const arg = mocks.logFindMany.mock.calls[0][0] as { select: Record<string, boolean>; take: number };
    expect(arg.take).toBe(20);
    expect(arg.select).not.toHaveProperty('body');
  });
});

// ─── Route: GET /debug-profile + GET /preferences ────────────────────────────

describe('GET /notifications/admin/debug-profile', () => {
  it('builds the profile for req.user.id', async () => {
    const app = buildApp('SELF');
    const res = await request(app).get('/notifications/admin/debug-profile');
    expect(res.status).toBe(200);
    expect(mocks.buildNotificationContext).toHaveBeenCalledWith('SELF');
    expect(res.body).not.toHaveProperty('pushToken');
  });
});

describe('GET /notifications/admin/preferences', () => {
  it('upserts scoped to req.user.id', async () => {
    const app = buildApp('SELF');
    const res = await request(app).get('/notifications/admin/preferences');
    expect(res.status).toBe(200);
    const arg = mocks.preferenceUpsert.mock.calls[0][0] as {
      where: { userId: string };
      create: { userId: string };
    };
    expect(arg.where.userId).toBe('SELF');
    expect(arg.create.userId).toBe('SELF');
  });
});
