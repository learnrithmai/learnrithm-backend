/**
 * Regression tests: the four user endpoints (update-info, update-password,
 * export-data, get-country-plan) and the two streak endpoints (/streak,
 * /streakStatus) must require an authenticated session and must only ever
 * touch the SESSION user's account.
 *
 * All six shipped with no auth middleware at all — anyone could rewrite any
 * profile by user id, run an unauthenticated password oracle against any
 * account, read any account's plan/country by email, trigger a full
 * data-export email for any address, or forge/read any streak by email
 * (rsift re-appraisal findings "unauthenticated user endpoints" +
 * "unauthenticated streak endpoints").
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';

vi.mock('@/config/db/prisma', () => ({
  default: {
    user: { findUnique: vi.fn(), findFirst: vi.fn(), update: vi.fn() },
    course: { findMany: vi.fn().mockResolvedValue([]) },
    quizResult: { findMany: vi.fn().mockResolvedValue([]) },
    userProgress: { findUnique: vi.fn().mockResolvedValue(null) },
    subscriptionInvoice: { findMany: vi.fn().mockResolvedValue([]) },
    $transaction: vi.fn(),
  },
}));
vi.mock('@/utils/emailUtils', () => ({
  sendEmail: vi.fn().mockResolvedValue(undefined),
  sendRegisterEmail: vi.fn(),
  sendResetPasswordEmail: vi.fn(),
  sendSuccessResetPasswordEmail: vi.fn(),
  sendVerificationEmail: vi.fn(),
  sendSocialChannelsInvitationEmail: vi.fn(),
  sendParentNotificationEmail: vi.fn(),
}));
vi.mock('@/utils/streakUtil', () => ({
  createNewStreak: vi.fn(async (email: string) => ({ email, current: 1, longest: 1 })),
  getScore: vi.fn(async () => ({ email: 'x', score: 10 })),
  logStreakActivity: vi.fn(async (email: string) => ({ email, current: 2, longest: 2 })),
  getStreak: vi.fn(async (email: string) => ({ email, current: 3, longest: 3 })),
}));

import prisma from '@/config/db/prisma';
import userRouter from '@/routes/api/v2/user';
import streakRouter from '@/routes/api/v2/streak';
import { ENV } from '@/validations/envSchema';
import { createNewStreak, logStreakActivity, getStreak } from '@/utils/streakUtil';
import { sendEmail } from '@/utils/emailUtils';

const app = express();
app.use(express.json());
app.use('/user', userRouter);
// Mount the streak router bare: it declares /streak + /streakStatus itself
// (production nests it once more under /api/v2/streak, giving
// /api/v2/streak/streak — the double prefix is pre-existing and irrelevant
// to what these tests exercise, which is the middleware + self-scoping).
app.use(streakRouter);

const pm = prisma.user as any;

// 24-hex ids — the controllers validate the MongoDB ObjectId format.
const SESSION_ID = '507f1f77bcf86cd799439011';
const VICTIM_ID = '507f1f77bcf86cd799439022';
const SESSION_EMAIL = 'session@example.com';
const VICTIM_EMAIL = 'victim@example.com';

const SESSION_USER = {
  id: SESSION_ID,
  email: SESSION_EMAIL,
  name: 'Session User',
  method: 'normal',
  archived: false,
  password: bcrypt.hashSync('current-pass-1', 4),
};

// Real frontendSessionAuth runs — sign a token exactly like the frontend does
// (payload.user.id, HS256, shared JWT_SECRET).
const sessionHeader = () => ({
  Authorization: `Bearer ${jwt.sign(
    { user: { id: SESSION_ID, email: SESSION_EMAIL } },
    ENV.JWT_SECRET,
    { expiresIn: '10m' },
  )}`,
});

beforeEach(() => {
  vi.clearAllMocks();
  // Re-apply default resolutions clobbered by clearAllMocks.
  (prisma.course.findMany as any).mockResolvedValue([]);
  (prisma.quizResult.findMany as any).mockResolvedValue([]);
  (prisma.userProgress.findUnique as any).mockResolvedValue(null);
  (prisma.subscriptionInvoice.findMany as any).mockResolvedValue([]);
  (sendEmail as any).mockResolvedValue(undefined);
  pm.findUnique.mockResolvedValue(SESSION_USER);
  pm.update.mockImplementation(async (args: any) => ({ ...SESSION_USER, ...(args?.data ?? {}) }));
});

describe('POST /user/update-info — session required, self-scoped', () => {
  const body = { name: 'Renamed User', country: 'Nigeria' };

  it('returns 401 without a session and writes nothing (regression: was unauthenticated)', async () => {
    const res = await request(app)
      .post('/user/update-info')
      .send({ id: VICTIM_ID, ...body });

    expect(res.status).toBe(401);
    expect(pm.update).not.toHaveBeenCalled();
  });

  it('ignores the body id and updates the SESSION user', async () => {
    const res = await request(app)
      .post('/user/update-info')
      .set(sessionHeader())
      .send({ id: VICTIM_ID, ...body });

    expect(res.status).toBe(200);
    expect(pm.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: SESSION_ID } }),
    );
    expect(JSON.stringify(pm.update.mock.calls[0][0])).not.toContain(VICTIM_ID);
  });
});

describe('POST /user/update-password — session required, self-scoped', () => {
  const body = { password: 'current-pass-1', newPassword: 'fresh-pass-99' };

  it('returns 401 without a session and writes nothing (regression: was an unauthenticated password oracle)', async () => {
    const res = await request(app)
      .post('/user/update-password')
      .send({ id: VICTIM_ID, ...body });

    expect(res.status).toBe(401);
    expect(pm.update).not.toHaveBeenCalled();
  });

  it('ignores the body id and changes the SESSION user’s password', async () => {
    const res = await request(app)
      .post('/user/update-password')
      .set(sessionHeader())
      .send({ id: VICTIM_ID, ...body });

    expect(res.status).toBe(200);
    expect(pm.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: SESSION_ID } }),
    );
    expect(JSON.stringify(pm.update.mock.calls[0][0])).not.toContain(VICTIM_ID);
  });

  it('still rejects a wrong current password', async () => {
    const res = await request(app)
      .post('/user/update-password')
      .set(sessionHeader())
      .send({ id: SESSION_ID, password: 'wrong-pass-999', newPassword: 'fresh-pass-99' });

    expect(res.status).toBe(400);
    expect(pm.update).not.toHaveBeenCalled();
  });
});

describe('GET /user/get-country-plan/:email — session required, self-scoped', () => {
  it('returns 401 without a session (regression: any account was readable by email)', async () => {
    const res = await request(app).get(`/user/get-country-plan/${VICTIM_EMAIL}`);
    expect(res.status).toBe(401);
    expect(pm.findUnique).not.toHaveBeenCalled();
  });

  it('returns 403 when the :email param is another user', async () => {
    const res = await request(app)
      .get(`/user/get-country-plan/${VICTIM_EMAIL}`)
      .set(sessionHeader());

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('UNAUTHORIZED_EMAIL');
    expect(pm.findUnique).not.toHaveBeenCalled();
  });

  it('returns the session user’s plan/country for their own email', async () => {
    pm.findUnique.mockResolvedValue({ id: SESSION_ID, country: 'Nigeria', plan: 'charged_monthly' });

    const res = await request(app)
      .get(`/user/get-country-plan/${SESSION_EMAIL}`)
      .set(sessionHeader());

    expect(res.status).toBe(200);
    expect(res.body.user).toEqual({ userId: SESSION_ID, country: 'Nigeria', plan: 'charged_monthly' });
  });
});

describe('POST /user/export-data/:email — session required, self-scoped', () => {
  it('returns 401 without a session and sends no email (regression: export could be triggered for anyone)', async () => {
    const res = await request(app).post(`/user/export-data/${VICTIM_EMAIL}`);

    expect(res.status).toBe(401);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('returns 403 when the :email param is another user', async () => {
    const res = await request(app)
      .post(`/user/export-data/${VICTIM_EMAIL}`)
      .set(sessionHeader());

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('UNAUTHORIZED_EMAIL');
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('exports the session user’s own data for their own email', async () => {
    const res = await request(app)
      .post(`/user/export-data/${SESSION_EMAIL}`)
      .set(sessionHeader());

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendEmail.mock.calls[0][0].to).toBe(SESSION_EMAIL);
  });
});

describe('POST /streak — session required, writes scoped to the session user', () => {
  it('returns 401 without a session and writes nothing (regression: any streak could be forged by email)', async () => {
    const res = await request(app)
      .post('/streak')
      .send({ email: VICTIM_EMAIL, activity: 'login' });

    expect(res.status).toBe(401);
    expect(createNewStreak).not.toHaveBeenCalled();
    expect(logStreakActivity).not.toHaveBeenCalled();
  });

  it('creates a streak for the SESSION user and ignores the body email', async () => {
    const res = await request(app)
      .post('/streak')
      .set(sessionHeader())
      .send({ email: VICTIM_EMAIL, activity: 'login' });

    expect(res.status).toBe(200);
    expect(createNewStreak).toHaveBeenCalledWith(SESSION_EMAIL);
    expect(createNewStreak).not.toHaveBeenCalledWith(VICTIM_EMAIL);
  });

  it('logs activity for the SESSION user and ignores the body email', async () => {
    const res = await request(app)
      .post('/streak')
      .set(sessionHeader())
      .send({ email: VICTIM_EMAIL, activity: 'create_quiz' });

    expect(res.status).toBe(200);
    expect(logStreakActivity).toHaveBeenCalledWith(SESSION_EMAIL, 'create_quiz');
    expect(logStreakActivity).not.toHaveBeenCalledWith(VICTIM_EMAIL, 'create_quiz');
  });
});

describe('POST /streakStatus — session required, read scoped to the session user', () => {
  it('returns 401 without a session (regression: any streak was readable by email)', async () => {
    const res = await request(app)
      .post('/streakStatus')
      .send({ email: VICTIM_EMAIL });

    expect(res.status).toBe(401);
    expect(getStreak).not.toHaveBeenCalled();
  });

  it('reads the SESSION user’s streak and ignores the body email', async () => {
    const res = await request(app)
      .post('/streakStatus')
      .set(sessionHeader())
      .send({ email: VICTIM_EMAIL });

    expect(res.status).toBe(200);
    expect(getStreak).toHaveBeenCalledWith(SESSION_EMAIL);
    expect(getStreak).not.toHaveBeenCalledWith(VICTIM_EMAIL);
  });
});
