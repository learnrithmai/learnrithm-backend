/**
 * An account an admin suspended from the dashboard (archived, reason
 * "admin_disabled: ...") is refused at every sign-in path with the
 * suspension wording; an account the student deleted keeps its
 * "permanently deleted" answers. Also covers the paths that used to issue
 * tokens to archived accounts (refresh-tokens, google-native).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import cookieParser from 'cookie-parser';

vi.mock('@/config/db/prisma', () => ({
  default: {
    user: { findFirst: vi.fn(), findUnique: vi.fn(), update: vi.fn(), create: vi.fn() },
  },
}));
vi.mock('@/utils/tokenUtils', () => ({
  generateAuthTokens: vi.fn(async () => ({
    access: { token: 'access-token', expires: new Date() },
    refresh: { token: 'refresh-token', expires: new Date() },
  })),
  generateAccessToken: vi.fn(async () => ({ token: 'new-access', expires: new Date() })),
  generateResetPasswordToken: vi.fn(),
  generateVerifyEmailToken: vi.fn(),
  verifyToken: vi.fn(async () => ({ id: 't1', userId: 'u1', tokenExpires: new Date() })),
}));
vi.mock('@/utils/userUtils', () => ({
  toUserInterface: vi.fn((u: any) => ({ id: u.id, email: u.email, name: u.name })),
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
vi.mock('@/services/adTracking', () => ({ dispatchRegistrationEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/services/telegramSignupNotifier', () => ({ notifyTelegramSignup: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/utils/locationUtils', () => ({
  getUserCountryFromRequest: vi.fn().mockResolvedValue(null),
  detectCountryFromIP: vi.fn().mockResolvedValue(null),
}));
vi.mock('@/services/googleTokenVerifier', () => ({
  verifyAndExtractGoogleToken: vi.fn(async () => ({
    email: 'kid@example.com',
    googleId: 'g-1',
    name: 'Kid',
    picture: null,
  })),
}));

import prisma from '@/config/db/prisma';
import authRouter from '@/routes/api/v2/auth';
import { generateAccessToken, generateAuthTokens } from '@/utils/tokenUtils';
import { archivedRefusal, isAdminSuspended, SUSPENDED_MESSAGE } from '@/utils/accountSuspension';

const app = express();
app.use(express.json());
app.use(cookieParser());
app.use('/auth', authRouter);

const pm = prisma.user as any;
const suspended = {
  id: 'u1',
  email: 'kid@example.com',
  name: 'Kid',
  method: 'normal',
  archived: true,
  archivedReason: 'admin_disabled: abusive messages',
};
const selfDeleted = { ...suspended, archivedReason: 'user_requested_deletion' };

beforeEach(() => {
  vi.clearAllMocks();
});

describe('accountSuspension helpers', () => {
  it('tells an admin suspension apart from self-deletion', () => {
    expect(isAdminSuspended(suspended)).toBe(true);
    expect(isAdminSuspended(selfDeleted)).toBe(false);
    expect(isAdminSuspended({ archived: false, archivedReason: 'admin_disabled: x' })).toBe(false);
    expect(isAdminSuspended(null)).toBe(false);
    expect(archivedRefusal({ archived: false })).toBeNull();
    expect(archivedRefusal(suspended)?.status).toBe(403);
    expect(archivedRefusal(selfDeleted)?.status).toBe(410);
  });
});

describe('POST /auth/login', () => {
  const login = () =>
    request(app).post('/auth/login').send({ email: 'kid@example.com', password: 'pw123456', method: 'normal' });

  it('tells a suspended account to contact support', async () => {
    pm.findFirst.mockResolvedValueOnce(suspended);
    const res = await login();
    expect(res.status).toBe(403);
    expect(res.body.error).toBe(SUSPENDED_MESSAGE);
    expect(res.body.code).toBe('ACCOUNT_SUSPENDED');
    expect(generateAuthTokens).not.toHaveBeenCalled();
  });

  it('keeps the deleted-account answer for self-deleted accounts', async () => {
    pm.findFirst.mockResolvedValueOnce(selfDeleted);
    const res = await login();
    expect(res.status).toBe(401);
    expect(res.body.suggestion).toBe('This account was permanently deleted.');
    expect(generateAuthTokens).not.toHaveBeenCalled();
  });
});

describe('POST /auth/register', () => {
  const register = () =>
    request(app)
      .post('/auth/register')
      .send({ name: 'Kid', email: 'kid@example.com', password: 'pw123456', method: 'normal', howDidYouFindUs: 'x', age: 20, privacyPolicy: true });

  it('refuses re-signup of a suspended email with the suspension wording', async () => {
    pm.findUnique.mockResolvedValueOnce(suspended);
    const res = await register();
    expect(res.status).toBe(403);
    expect(res.body.errorMsg).toBe(SUSPENDED_MESSAGE);
    expect(pm.create).not.toHaveBeenCalled();
  });

  it('keeps 410 ACCOUNT_PERMANENTLY_DELETED for self-deleted accounts', async () => {
    pm.findUnique.mockResolvedValueOnce(selfDeleted);
    const res = await register();
    expect(res.status).toBe(410);
    expect(res.body.code).toBe('ACCOUNT_PERMANENTLY_DELETED');
  });
});

describe('POST /auth/refresh-tokens', () => {
  it('does not issue a new access token to a suspended account', async () => {
    pm.findFirst.mockResolvedValueOnce(suspended);
    const res = await request(app).post('/auth/refresh-tokens').send({ refreshToken: 'r' });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe(SUSPENDED_MESSAGE);
    expect(generateAccessToken).not.toHaveBeenCalled();
  });

  it('does not issue a new access token to a self-deleted account', async () => {
    pm.findFirst.mockResolvedValueOnce(selfDeleted);
    const res = await request(app).post('/auth/refresh-tokens').send({ refreshToken: 'r' });
    expect(res.status).toBe(401);
    expect(generateAccessToken).not.toHaveBeenCalled();
  });

  it('still refreshes an active account', async () => {
    pm.findFirst.mockResolvedValueOnce({ ...suspended, archived: false, archivedReason: null });
    const res = await request(app).post('/auth/refresh-tokens').send({ refreshToken: 'r' });
    expect(res.status).toBe(200);
  });
});

describe('POST /auth/google-native', () => {
  it('refuses a suspended account found by Google ID', async () => {
    pm.findFirst.mockResolvedValueOnce(suspended);
    const res = await request(app).post('/auth/google-native').send({ idToken: 't' });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe(SUSPENDED_MESSAGE);
    expect(generateAuthTokens).not.toHaveBeenCalled();
  });

  it('refuses to link or sign in a suspended account found by email', async () => {
    pm.findFirst.mockResolvedValueOnce(null);
    pm.findUnique.mockResolvedValueOnce(suspended);
    const res = await request(app).post('/auth/google-native').send({ idToken: 't' });
    expect(res.status).toBe(403);
    expect(pm.update).not.toHaveBeenCalled();
    expect(generateAuthTokens).not.toHaveBeenCalled();
  });

  it('refuses a self-deleted account found by email with 410', async () => {
    pm.findFirst.mockResolvedValueOnce(null);
    pm.findUnique.mockResolvedValueOnce(selfDeleted);
    const res = await request(app).post('/auth/google-native').send({ idToken: 't' });
    expect(res.status).toBe(410);
    expect(generateAuthTokens).not.toHaveBeenCalled();
  });
});
