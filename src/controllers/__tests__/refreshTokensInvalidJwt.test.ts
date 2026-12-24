/**
 * POST /auth/refresh-tokens with a refresh token whose JWT does not verify
 * (expired, malformed, signed with another secret). This is a definitive auth
 * failure, so it must answer 401; it used to answer 500. Uses the REAL
 * tokenUtils so the error raised by verifyToken is the production one.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import cookieParser from 'cookie-parser';
import jwt from 'jsonwebtoken';

vi.mock('@/config/db/prisma', () => ({
  default: {
    user: { findFirst: vi.fn(), findUnique: vi.fn(), update: vi.fn(), create: vi.fn() },
    token: { findFirst: vi.fn(), delete: vi.fn(), deleteMany: vi.fn(), create: vi.fn() },
  },
}));
vi.mock('@/utils/emailUtils', () => ({
  sendRegisterEmail: vi.fn(),
  sendResetPasswordEmail: vi.fn(),
  sendSuccessResetPasswordEmail: vi.fn(),
  sendVerificationEmail: vi.fn(),
  sendSocialChannelsInvitationEmail: vi.fn(),
  sendParentNotificationEmail: vi.fn(),
  sendEmail: vi.fn(),
}));
vi.mock('@/services/brevoService', () => ({ createOrUpdateContact: vi.fn() }));
vi.mock('@/services/convertkit.service', () => ({
  convertKitService: { addSubscriberToNewsletter: vi.fn() },
}));
vi.mock('@/services/adTracking', () => ({ dispatchRegistrationEvent: vi.fn() }));
vi.mock('@/services/telegramSignupNotifier', () => ({ notifyTelegramSignup: vi.fn() }));

import prisma from '@/config/db/prisma';
import authRouter from '@/routes/api/v2/auth';
import { ENV } from '@/validations/envSchema';

const app = express();
app.use(express.json());
app.use(cookieParser());
app.use('/auth', authRouter);

const db = prisma as any;
const now = () => Math.floor(Date.now() / 1000);
const sign = (secret: string, exp: number) =>
  jwt.sign({ sub: 'u1', type: 'refresh', iat: now() - 7200, exp }, secret);
const refresh = (refreshToken: string) =>
  request(app).post('/auth/refresh-tokens').send({ refreshToken });

beforeEach(() => {
  vi.resetAllMocks();
});

describe('POST /auth/refresh-tokens with an unverifiable JWT', () => {
  it.each([
    ['expired', () => sign(ENV.JWT_SECRET, now() - 3600)],
    ['malformed', () => 'not-a-jwt'],
    ['signed with another secret', () => sign('some-other-secret', now() + 3600)],
  ])('answers 401 and clears the cookie when the token is %s', async (_label, makeToken) => {
    const res = await refresh(makeToken());
    expect({ status: res.status, body: res.body }).toEqual({
      status: 401,
      body: { error: 'Your session has expired. Please sign in again.' },
    });
    expect(res.headers['set-cookie']?.[0]).toMatch(/^jwt=;/);
    expect(db.token.findFirst).not.toHaveBeenCalled();
  });

  it('still answers 401 when the token record is gone from the DB', async () => {
    db.token.findFirst.mockResolvedValue(null);
    const res = await refresh(sign(ENV.JWT_SECRET, now() + 3600));
    expect(res.status).toBe(401);
  });

  it('still answers 500 on a database failure, so clients keep the session and retry', async () => {
    db.token.findFirst.mockRejectedValue(new Error('Server selection timeout'));
    const res = await refresh(sign(ENV.JWT_SECRET, now() + 3600));
    expect(res.status).toBe(500);
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('still issues a new access token for a valid refresh token', async () => {
    db.token.findFirst.mockResolvedValue({ id: 't1', userId: 'u1', tokenExpires: new Date() });
    db.user.findFirst.mockResolvedValue({ id: 'u1', email: 'kid@example.com', name: 'Kid', method: 'normal' });
    const res = await refresh(sign(ENV.JWT_SECRET, now() + 3600));
    expect(res.status).toBe(200);
    expect(res.body.tokens.access.token).toEqual(expect.any(String));
  });
});
