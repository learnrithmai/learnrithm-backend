/**
 * Regression tests: POST /auth/login must never issue tokens from an email
 * alone.
 *
 * The handler used to branch on the client-asserted `method` and only run the
 * bcrypt check for method="normal" — so { email, method: "google" } (or
 * facebook/apple/instagram/twitter) minted the full auth tokens for any
 * social-method account with no credential at all (rsift re-appraisal
 * finding "email-only login issues tokens for social-method accounts").
 *
 * Fixed semantics:
 *  - non-normal methods are rejected (403 PROVIDER_LOGIN_REQUIRED) before any
 *    user lookup, pointing the caller at their provider's flow;
 *  - method="normal" still requires email + bcrypt password;
 *  - a historically-social account WITH a password backup can log in via
 *    method="normal" only;
 *  - a social-method account WITHOUT a password gets the same 404 an unknown
 *    email gets (unchanged enumeration surface).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import bcrypt from 'bcryptjs';

vi.mock('@/config/db/prisma', () => ({
  default: {
    user: { findFirst: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
  },
}));
vi.mock('@/utils/tokenUtils', () => ({
  generateAuthTokens: vi.fn(async () => ({
    access: { token: 'access-token', expires: new Date() },
    refresh: { token: 'refresh-token', expires: new Date() },
  })),
  generateAccessToken: vi.fn(),
  generateResetPasswordToken: vi.fn(),
  generateVerifyEmailToken: vi.fn(),
  verifyToken: vi.fn(),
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
vi.mock('@/utils/locationUtils', () => ({ getUserCountryFromRequest: vi.fn().mockResolvedValue(null) }));

import prisma from '@/config/db/prisma';
import authRouter from '@/routes/api/v2/auth';
import { generateAuthTokens } from '@/utils/tokenUtils';

const app = express();
app.use(express.json());
app.use('/auth', authRouter);

const pm = prisma.user as any;

const PASSWORD = 'sup3rsecret1';
const PASSWORD_HASH = bcrypt.hashSync(PASSWORD, 4); // low cost — tests only

const normalUser = {
  id: 'u-normal',
  email: 'normal@example.com',
  name: 'Normal User',
  method: 'normal',
  archived: false,
  password: PASSWORD_HASH,
};

const googleUser = {
  id: 'u-google',
  email: 'google@example.com',
  name: 'Google User',
  method: 'google',
  archived: false,
  password: null,
};

const googleUserWithBackup = {
  ...googleUser,
  email: 'google-with-password@example.com',
  password: PASSWORD_HASH,
};

beforeEach(() => {
  vi.clearAllMocks();
  pm.findFirst.mockReset();
  pm.findUnique.mockReset();
  pm.update.mockReset();
  // prisma.user.update feeds toUserInterface → generateAuthTokens; return a
  // shaped row by default (tests can still override per case).
  pm.update.mockImplementation(async (args: any) => ({
    id: args?.where?.id,
    email: 'normal@example.com',
    name: 'Normal User',
    method: 'normal',
    ...(args?.data ?? {}),
  }));
});

const login = (body: Record<string, unknown>) =>
  request(app).post('/auth/login').send({ dontRememberMe: false, ...body });

describe('POST /auth/login — social methods are provider-only', () => {
  it.each(['google', 'facebook', 'apple', 'instagram', 'twitter'])(
    'rejects method=%s with PROVIDER_LOGIN_REQUIRED and issues no tokens',
    async (socialMethod) => {
      const res = await login({
        email: googleUser.email,
        password: undefined,
        method: socialMethod,
      });

      expect(res.status).toBe(403);
      expect(res.body.code).toBe('PROVIDER_LOGIN_REQUIRED');
      expect(res.body.method).toBe(socialMethod);
      expect(res.body.error).toMatch(/sign-in|sign in|continue with/i);
      // No tokens were minted and no user record was touched.
      expect(generateAuthTokens).not.toHaveBeenCalled();
      expect(pm.update).not.toHaveBeenCalled();
    },
  );

  it('rejects a social method before ANY user lookup (no enumeration, no reads)', async () => {
    const res = await login({ email: 'whoever@example.com', method: 'google' });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PROVIDER_LOGIN_REQUIRED');
    expect(pm.findFirst).not.toHaveBeenCalled();
    expect(pm.findUnique).not.toHaveBeenCalled();
    expect(generateAuthTokens).not.toHaveBeenCalled();
  });

  it('does not update the account image for a social-method login attempt', async () => {
    // The old handler wrote req.body.image straight to the victim row.
    await login({ email: googleUser.email, method: 'google', image: 'https://evil.example/x.png' });
    expect(pm.update).not.toHaveBeenCalled();
  });
});

describe('POST /auth/login — method=normal still requires the bcrypt password', () => {
  it('logs a normal-method user in with the correct password', async () => {
    pm.findFirst
      .mockResolvedValueOnce(null) // deleted-account check
      .mockResolvedValueOnce(normalUser); // account lookup (email-only now)

    const res = await login({ email: normalUser.email, password: PASSWORD, method: 'normal' });

    expect(res.status).toBe(200);
    expect(res.body.success).toMatch(/Login successful/);
    expect(res.body.userData.tokens.access.token).toBe('access-token');
    expect(pm.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: normalUser.id } }),
    );
    expect(generateAuthTokens).toHaveBeenCalledTimes(1);
  });

  it('returns 401 for a wrong password', async () => {
    pm.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(normalUser);

    const res = await login({ email: normalUser.email, password: 'wrong-pass-99', method: 'normal' });

    expect(res.status).toBe(401);
    expect(res.body.error).toBe('Invalid password');
    expect(generateAuthTokens).not.toHaveBeenCalled();
  });

  it('returns 404 when no password is supplied at all', async () => {
    pm.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(normalUser);

    const res = await login({ email: normalUser.email, method: 'normal' });

    expect(res.status).toBe(404);
    expect(generateAuthTokens).not.toHaveBeenCalled();
  });

  it('still reports a soft-deleted account as ACCOUNT_DELETED', async () => {
    pm.findFirst
      .mockResolvedValueOnce({ id: normalUser.id, archived: true, method: 'normal' });

    const res = await login({ email: normalUser.email, password: PASSWORD, method: 'normal' });

    expect(res.status).toBe(401);
    expect(res.body.code).toBe('ACCOUNT_DELETED');
    expect(generateAuthTokens).not.toHaveBeenCalled();
  });
});

describe('POST /auth/login — social account with a password backup', () => {
  it('logs in via method=normal with the correct password (normal-method login only)', async () => {
    pm.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(googleUserWithBackup);

    const res = await login({
      email: googleUserWithBackup.email,
      password: PASSWORD,
      method: 'normal',
    });

    expect(res.status).toBe(200);
    expect(res.body.userData.user.id).toBe(googleUserWithBackup.id);
    expect(generateAuthTokens).toHaveBeenCalledTimes(1);
  });

  it('still 401s on a wrong password for that account', async () => {
    pm.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(googleUserWithBackup);

    const res = await login({
      email: googleUserWithBackup.email,
      password: 'nope-wrong-1',
      method: 'normal',
    });

    expect(res.status).toBe(401);
    expect(generateAuthTokens).not.toHaveBeenCalled();
  });

  it('gives a social account WITHOUT a password the same 404 an unknown email gets', async () => {
    pm.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(googleUser);

    const res = await login({ email: googleUser.email, password: PASSWORD, method: 'normal' });

    expect(res.status).toBe(404);
    expect(res.body.error).toBe('User with that email not found');
    expect(generateAuthTokens).not.toHaveBeenCalled();
  });
});
