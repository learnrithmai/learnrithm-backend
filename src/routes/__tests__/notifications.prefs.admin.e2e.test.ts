/**
 * END-TO-END HTTP tests for the notification PREFERENCES + ADMIN/DEBUG surface.
 *
 * spec coverage:
 *   - Phase 33 — PATCH /api/v2/notifications/preferences (partial flag updates)
 *   - Phase 49 — GET  /admin/debug-profile + /admin/log (PII-free inspection)
 *   - Phase 50 — POST /admin/test (developer self-test, self-only)
 *
 * Approach: the REAL route handlers (expoNotificationsRouter +
 * notificationsAdminRouter) are mounted at the REAL v2 paths and driven via
 * supertest. Auth is short-circuited to req.user.id = SELF using the same
 * middleware-injection pattern used by notificationsAdmin.test.ts (mirrors
 * frontendSessionAuth's contract — 401 without a Bearer token). Every data
 * service + prisma is mocked at the boundary so no DB or live push traffic
 * occurs.
 *
 * Load-bearing invariants verified here:
 *   1. PATCH /preferences uses req.user.id ONLY — body.userId cannot redirect
 *      the recipient, and non-whitelisted body fields never reach the row.
 *   2. GET /admin/debug-profile leaks NO PII — the serialized JSON contains no
 *      pushToken / expoPushToken / email at any depth, and the route still
 *      returns 200 with a partial profile when the service degrades.
 *   3. GET /admin/log scopes to req.user.id, clamps limit to (0, 50], and never
 *      selects the NotificationLog body column.
 *   4. POST /admin/test notifies req.user.id ONLY — triggerSelfTest receives
 *      req.user.id and never a body-sourced userId.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import express, { Request, Response, NextFunction } from 'express';
import request from 'supertest';

// ─── Hoisted mocks (factories run before the SUT imports resolve) ────────────
// NotificationType values + the derived enum live inside the hoisted block so
// the notificationRouter factory can reference them without hitting a TDZ
// (vi.mock factories execute during import resolution, before module-level
// consts are initialized). They mirror @/notifications/constants.
const mocks = vi.hoisted(() => {
  const TYPE_VALUES = [
    'course_ready', 'quiz_ready', 'welcome_pro', 'limit_warning', 'limit_reached',
    'xp_earned', 'level_up', 'subscription', 'daily_learning', 'streak_at_risk',
    'streak_extended', 'streak_milestone', 'course_continuation', 'abandoned_lesson',
    'abandoned_quiz', 'quiz_performance', 'reengagement',
  ] as const;
  const NotificationType = Object.fromEntries(
    TYPE_VALUES.map((v) => [v.toUpperCase(), v]),
  );
  return {
    preferenceUpsert: vi.fn(),
    logFindMany: vi.fn(),
    updateNotificationPreference: vi.fn(),
    buildDebugProfile: vi.fn(),
    triggerSelfTest: vi.fn(),
    isKnownNotificationType: vi.fn(),
    buildNotificationContext: vi.fn(),
    sendNotification: vi.fn(),
    TYPE_VALUES,
    NotificationType,
  };
});

vi.mock('@/config/db/prisma', () => ({
  default: {
    notificationPreference: { upsert: mocks.preferenceUpsert },
    notificationLog: { findMany: mocks.logFindMany },
  },
}));

vi.mock('@/services/deviceService', () => ({
  updateNotificationPreference: mocks.updateNotificationPreference,
}));

vi.mock('@/services/notifications/adminProfile', () => ({
  buildDebugProfile: mocks.buildDebugProfile,
  triggerSelfTest: mocks.triggerSelfTest,
  isKnownNotificationType: mocks.isKnownNotificationType,
}));

vi.mock('@/services/notifications/learnerProfile', () => ({
  buildNotificationContext: mocks.buildNotificationContext,
}));

vi.mock('@/services/notificationRouter', () => ({
  sendNotification: mocks.sendNotification,
  NotificationType: mocks.NotificationType,
}));

// Whitelist mirror of deviceService.PREFERENCE_ALLOWED_KEYS. The mock applies
// the same filter the real service does, so the HTTP-level whitelist assertion
// observes what would actually be persisted (userId / id / timestamps dropped).
const PREFERENCE_ALLOWED_KEYS = new Set<string>([
  'enabled', 'learningReminders', 'courseReminders', 'quizReminders',
  'streakReminders', 'milestones', 'reengagement', 'quietHoursEnabled',
  'quietHoursStart', 'quietHoursEnd', 'preferredLocalHour', 'maxPerDay',
  'minHoursBetweenNotifications', 'timezone',
]);

import notificationsAdminRouter from '@/routes/api/v2/notificationsAdmin';
import expoNotificationsRouter from '@/routes/api/v2/expoNotifications';

// ─── Helpers ─────────────────────────────────────────────────────────────────

const SELF = 'SELF';
const AUTH = 'Bearer test-session-token';

/**
 * Auth-mock middleware — mirrors frontendSessionAuth's contract: a missing
 * Bearer token yields 401, otherwise req.user is populated. Reuses the
 * middleware-injection pattern from notificationsAdmin.test.ts.
 */
function testAuth(req: Request, res: Response, next: NextFunction): void {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }
  (req as unknown as { user: { id: string } }).user = { id: SELF };
  next();
}

/** Build the test app with the real routers at the real v2 mount paths. */
function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/v2/notifications', testAuth, expoNotificationsRouter);
  app.use('/api/v2/notifications/admin', testAuth, notificationsAdminRouter);
  return app;
}

/** A PII-free NotificationPreference row mirror. */
function fakePreference(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    userId: SELF,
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
    maxPerDay: 3,
    minHoursBetweenNotifications: 3,
    timezone: 'America/New_York',
    ...overrides,
  };
}

/** A PII-free debug-profile mirror (what buildDebugProfile produces). */
function fakeDebugProfile(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    context: {
      currentStreak: 7,
      longestStreak: 12,
      streakStatus: 'ACTIVE',
      timezone: 'America/New_York',
      localDate: '2026-08-12',
      localHour: 9,
      notificationsToday: 1,
      lastNotificationAt: '2026-08-12T13:00:00.000Z',
      lastLearningAt: '2026-08-11T13:00:00.000Z',
      recentNotificationReasons: ['DAILY_LEARNING_HABIT'],
      preferredLearningHour: 9,
      activeCourseName: 'Algebra Basics',
      activeQuizName: null,
      unfinishedCourseCount: 1,
      unfinishedQuizCount: 0,
      prefs: {
        enabled: true,
        learningReminders: true,
        maxPerDay: 3,
        preferredLocalHour: 9,
      },
    },
    devices: [
      {
        platform: 'ios',
        appVersion: '1.2.3',
        bundleId: 'com.app',
        isActive: true,
        lastSeenAt: '2026-08-12T13:00:00.000Z',
        invalidAt: null,
      },
    ],
    nextScheduled: { type: 'daily_learning', scheduledFor: '2026-08-12T14:00:00.000Z' },
    recentLogs: [
      {
        type: 'daily_learning',
        reason: 'DAILY_LEARNING_HABIT',
        status: 'sent',
        createdAt: '2026-08-12T13:00:00.000Z',
      },
    ],
    recentActivity: [
      { eventType: 'APP_OPENED', occurredAt: '2026-08-12T13:00:00.000Z' },
    ],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();

  // deviceService.updateNotificationPreference — apply the real whitelist so
  // the HTTP test observes what would actually be persisted.
  mocks.updateNotificationPreference.mockImplementation(
    async (userId: string, patch: Record<string, unknown>) => {
      const safe: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(patch)) {
        if (PREFERENCE_ALLOWED_KEYS.has(k)) safe[k] = v;
      }
      return fakePreference({ userId, ...safe });
    },
  );
  mocks.preferenceUpsert.mockResolvedValue(fakePreference());
  mocks.logFindMany.mockResolvedValue([
    {
      type: 'daily_learning',
      reason: 'DAILY_LEARNING_HABIT',
      status: 'sent',
      createdAt: '2026-08-12T13:00:00.000Z',
    },
  ]);
  mocks.buildDebugProfile.mockResolvedValue(fakeDebugProfile());
  mocks.triggerSelfTest.mockResolvedValue({ success: true });
  mocks.isKnownNotificationType.mockImplementation((v: unknown) =>
    typeof v === 'string' && (mocks.TYPE_VALUES as readonly string[]).includes(v),
  );
  mocks.buildNotificationContext.mockResolvedValue({});
  mocks.sendNotification.mockResolvedValue({ success: true, service: 'expo' });
});

// ─── PATCH /api/v2/notifications/preferences (Phase 33) ──────────────────────

describe('PATCH /api/v2/notifications/preferences', () => {
  it('accepts a partial flag set { learningReminders: false }', async () => {
    const app = buildApp();
    const res = await request(app)
      .patch('/api/v2/notifications/preferences')
      .set('Authorization', AUTH)
      .send({ learningReminders: false });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, preferences: expect.any(Object) });
    expect(res.body.preferences.learningReminders).toBe(false);
    expect(mocks.updateNotificationPreference).toHaveBeenCalledWith('SELF', {
      learningReminders: false,
    });
  });

  it('accepts quiet-hours window { quietHoursStart: 22, quietHoursEnd: 8 }', async () => {
    const app = buildApp();
    const res = await request(app)
      .patch('/api/v2/notifications/preferences')
      .set('Authorization', AUTH)
      .send({ quietHoursStart: 22, quietHoursEnd: 8 });

    expect(res.status).toBe(200);
    expect(res.body.preferences.quietHoursStart).toBe(22);
    expect(res.body.preferences.quietHoursEnd).toBe(8);
    // Route coerces local-hour fields to numbers before passing to the service.
    const [, patch] = mocks.updateNotificationPreference.mock.calls[0] as [
      string,
      Record<string, unknown>,
    ];
    expect(patch).toEqual({ quietHoursStart: 22, quietHoursEnd: 8 });
  });

  it('accepts { preferredLocalHour: 19 }', async () => {
    const app = buildApp();
    const res = await request(app)
      .patch('/api/v2/notifications/preferences')
      .set('Authorization', AUTH)
      .send({ preferredLocalHour: 19 });

    expect(res.status).toBe(200);
    expect(res.body.preferences.preferredLocalHour).toBe(19);
  });

  it('accepts { maxPerDay: 5 }', async () => {
    const app = buildApp();
    const res = await request(app)
      .patch('/api/v2/notifications/preferences')
      .set('Authorization', AUTH)
      .send({ maxPerDay: 5 });

    expect(res.status).toBe(200);
    expect(res.body.preferences.maxPerDay).toBe(5);
  });

  it('uses req.user.id ONLY — body.userId / id cannot redirect the recipient', async () => {
    const app = buildApp();
    const res = await request(app)
      .patch('/api/v2/notifications/preferences')
      .set('Authorization', AUTH)
      .send({ userId: 'FOREIGN', id: 'evil-id', learningReminders: false });

    expect(res.status).toBe(200);
    // Route passed req.user.id as the first arg — never body.userId.
    const [calledUserId, patch] = mocks.updateNotificationPreference.mock.calls[0] as [
      string,
      Record<string, unknown>,
    ];
    expect(calledUserId).toBe('SELF');
    expect(calledUserId).not.toBe('FOREIGN');
    // The whitelisted field was applied; non-whitelisted userId/id were dropped
    // by the service, so the persisted row still belongs to SELF.
    expect(patch.learningReminders).toBe(false);
    expect(res.body.preferences.userId).toBe('SELF');
    expect(res.body.preferences.learningReminders).toBe(false);
  });

  it('rejects an out-of-range local hour with 400', async () => {
    const app = buildApp();
    const res = await request(app)
      .patch('/api/v2/notifications/preferences')
      .set('Authorization', AUTH)
      .send({ preferredLocalHour: 25 });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/preferredLocalHour must be an integer 0-23/);
    expect(mocks.updateNotificationPreference).not.toHaveBeenCalled();
  });
});

// ─── GET /api/v2/notifications/admin/debug-profile (Phase 49) ────────────────

describe('GET /api/v2/notifications/admin/debug-profile', () => {
  it('builds the profile for req.user.id and returns 200', async () => {
    const app = buildApp();
    const res = await request(app)
      .get('/api/v2/notifications/admin/debug-profile')
      .set('Authorization', AUTH);

    expect(res.status).toBe(200);
    expect(mocks.buildDebugProfile).toHaveBeenCalledTimes(1);
    expect(mocks.buildDebugProfile).toHaveBeenCalledWith('SELF');
  });

  it('serialized JSON contains NO PII (deep scan)', async () => {
    const app = buildApp();
    const res = await request(app)
      .get('/api/v2/notifications/admin/debug-profile')
      .set('Authorization', AUTH);

    expect(res.status).toBe(200);
    const json = JSON.stringify(res.body);
    expect(json).not.toContain('pushToken');
    expect(json).not.toContain('expoPushToken');
    expect(json).not.toContain('email');
  });

  it('carries the safe context fields the spec requires', async () => {
    const app = buildApp();
    const res = await request(app)
      .get('/api/v2/notifications/admin/debug-profile')
      .set('Authorization', AUTH);

    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('context');
    expect(res.body.context).toMatchObject({
      currentStreak: 7,
      localHour: 9,
      timezone: 'America/New_York',
    });
    expect(res.body.context).toHaveProperty('prefs');
    expect(res.body).toHaveProperty('devices');
    expect(res.body).toHaveProperty('nextScheduled');
    expect(res.body).toHaveProperty('recentLogs');
    expect(res.body).toHaveProperty('recentActivity');
  });

  it('degrades gracefully — still 200 with a partial profile when context fails', async () => {
    // buildDebugProfile catches a context-build failure internally and returns
    // a partial profile; the route must pass it through with 200.
    mocks.buildDebugProfile.mockResolvedValueOnce(
      fakeDebugProfile({
        context: { error: 'context_unavailable: boom' },
        nextScheduled: { type: null, scheduledFor: null, error: 'engine_unavailable: boom' },
      }),
    );
    const app = buildApp();
    const res = await request(app)
      .get('/api/v2/notifications/admin/debug-profile')
      .set('Authorization', AUTH);

    expect(res.status).toBe(200);
    expect(res.body.context.error).toContain('context_unavailable');
    // other sections still populate
    expect(res.body).toHaveProperty('devices');
    expect(res.body).toHaveProperty('recentLogs');
  });
});

// ─── GET /api/v2/notifications/admin/log (Phase 49) ──────────────────────────

describe('GET /api/v2/notifications/admin/log', () => {
  it('scopes the query to req.user.id and clamps limit to 50', async () => {
    const app = buildApp();
    const res = await request(app)
      .get('/api/v2/notifications/admin/log?limit=9999')
      .set('Authorization', AUTH);

    expect(res.status).toBe(200);
    expect(res.body.limit).toBe(50);
    const arg = mocks.logFindMany.mock.calls[0][0] as {
      where: { userId: string };
      take: number;
    };
    expect(arg.where.userId).toBe('SELF');
    expect(arg.take).toBe(50);
  });

  it('passes an in-range limit through untouched', async () => {
    const app = buildApp();
    const res = await request(app)
      .get('/api/v2/notifications/admin/log?limit=5')
      .set('Authorization', AUTH);

    expect(res.status).toBe(200);
    expect(res.body.limit).toBe(5);
    const arg = mocks.logFindMany.mock.calls[0][0] as { take: number };
    expect(arg.take).toBe(5);
  });

  it('defaults limit to 20 when missing or non-positive', async () => {
    const app = buildApp();
    const res = await request(app)
      .get('/api/v2/notifications/admin/log')
      .set('Authorization', AUTH);

    expect(res.status).toBe(200);
    expect(res.body.limit).toBe(20);
    const arg = mocks.logFindMany.mock.calls[0][0] as { take: number };
    expect(arg.take).toBe(20);
  });

  it('honors a status filter', async () => {
    const app = buildApp();
    await request(app)
      .get('/api/v2/notifications/admin/log?status=opened')
      .set('Authorization', AUTH);

    const arg = mocks.logFindMany.mock.calls[0][0] as {
      where: { userId: string; status?: string };
    };
    expect(arg.where.userId).toBe('SELF');
    expect(arg.where.status).toBe('opened');
  });

  it('never selects the PII body column', async () => {
    const app = buildApp();
    await request(app)
      .get('/api/v2/notifications/admin/log')
      .set('Authorization', AUTH);

    const arg = mocks.logFindMany.mock.calls[0][0] as {
      select: Record<string, boolean>;
    };
    expect(arg.select).not.toHaveProperty('body');
  });
});

// ─── POST /api/v2/notifications/admin/test (Phase 50) ────────────────────────

describe('POST /api/v2/notifications/admin/test — self-only invariant', () => {
  it('sends to req.user.id ONLY and IGNORES a foreign userId in the body', async () => {
    const app = buildApp();
    const res = await request(app)
      .post('/api/v2/notifications/admin/test')
      .set('Authorization', AUTH)
      .send({ type: 'course_ready', userId: 'FOREIGN_TARGET' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true });
    expect(mocks.triggerSelfTest).toHaveBeenCalledTimes(1);
    const [recipient, type] = mocks.triggerSelfTest.mock.calls[0] as [string, string];
    expect(recipient).toBe('SELF');
    expect(recipient).not.toBe('FOREIGN_TARGET');
    expect(type).toBe('course_ready');
  });

  it('returns 400 + the allowed-values list for an unknown type', async () => {
    const app = buildApp();
    const res = await request(app)
      .post('/api/v2/notifications/admin/test')
      .set('Authorization', AUTH)
      .send({ type: 'bogus_type' });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Invalid or missing "type"/);
    expect(Array.isArray(res.body.allowed)).toBe(true);
    expect(res.body.allowed).toContain('course_ready');
    expect(mocks.triggerSelfTest).not.toHaveBeenCalled();
    expect(mocks.sendNotification).not.toHaveBeenCalled();
  });

  it('returns 400 when type is missing entirely', async () => {
    const app = buildApp();
    const res = await request(app)
      .post('/api/v2/notifications/admin/test')
      .set('Authorization', AUTH)
      .send({});

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Invalid or missing "type"/);
    expect(mocks.triggerSelfTest).not.toHaveBeenCalled();
  });
});

// ─── GET /api/v2/notifications/admin/preferences (Phase 49) ──────────────────

describe('GET /api/v2/notifications/admin/preferences', () => {
  it('returns the preference row scoped to req.user.id', async () => {
    mocks.preferenceUpsert.mockResolvedValueOnce(fakePreference({ maxPerDay: 7 }));
    const app = buildApp();
    const res = await request(app)
      .get('/api/v2/notifications/admin/preferences')
      .set('Authorization', AUTH);

    expect(res.status).toBe(200);
    expect(res.body.userId).toBe('SELF');
    expect(res.body.maxPerDay).toBe(7);
    const arg = mocks.preferenceUpsert.mock.calls[0][0] as {
      where: { userId: string };
      create: { userId: string };
      update: Record<string, never>;
    };
    expect(arg.where.userId).toBe('SELF');
    expect(arg.create.userId).toBe('SELF');
    expect(arg.update).toEqual({});
  });
});

// ─── Auth gate (all routes) ──────────────────────────────────────────────────

describe('Unauthenticated requests', () => {
  it('PATCH /preferences without a Bearer token → 401', async () => {
    const app = buildApp();
    const res = await request(app)
      .patch('/api/v2/notifications/preferences')
      .send({ learningReminders: false }); // no Authorization header

    expect(res.status).toBe(401);
    expect(mocks.updateNotificationPreference).not.toHaveBeenCalled();
  });

  it('GET /admin/debug-profile without a Bearer token → 401', async () => {
    const app = buildApp();
    const res = await request(app).get('/api/v2/notifications/admin/debug-profile');

    expect(res.status).toBe(401);
    expect(mocks.buildDebugProfile).not.toHaveBeenCalled();
  });

  it('POST /admin/test without a Bearer token → 401', async () => {
    const app = buildApp();
    const res = await request(app)
      .post('/api/v2/notifications/admin/test')
      .send({ type: 'course_ready' });

    expect(res.status).toBe(401);
    expect(mocks.triggerSelfTest).not.toHaveBeenCalled();
  });
});
