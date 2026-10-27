/**
 * Regression tests: /oauth/link and /oauth/unlink must require an
 * authenticated session and must only ever mutate the SESSION user's account.
 *
 * Previously both routes were mounted in the public /oauth section with no
 * auth at all — any caller could flip any userId's auth method by posting
 * { userId, provider } (rsift appraisal finding "Unauthenticated
 * Apple-OAuth account takeover chain", /link|/unlink leg).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import jwt from 'jsonwebtoken';

vi.mock('@/config/db/prisma', () => ({
  default: {
    user: { findFirst: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
  },
}));
vi.mock('apple-signin-auth', () => ({ default: { verifyIdToken: vi.fn() } }));
vi.mock('@/utils/tokenUtils', () => ({ generateAuthTokens: vi.fn() }));
vi.mock('@/utils/userUtils', () => ({
  toUserInterface: vi.fn((u: any) => ({ id: u.id, email: u.email, name: u.name })),
}));
vi.mock('@/services/brevoService', () => ({ createOrUpdateContact: vi.fn() }));
vi.mock('@/services/convertkit.service', () => ({
  convertKitService: { addSubscriberToNewsletter: vi.fn() },
}));
vi.mock('@/services/adTracking', () => ({ dispatchRegistrationEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/services/telegramSignupNotifier', () => ({ notifyTelegramSignup: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/utils/locationUtils', () => ({ getUserCountryFromRequest: vi.fn().mockResolvedValue(null) }));

import prisma from '@/config/db/prisma';
import oauthRouter from '@/routes/api/v2/oauth';
import { ENV } from '@/validations/envSchema';

const app = express();
app.use(express.json());
app.use('/oauth', oauthRouter);

const pm = prisma.user as any;
const SESSION_USER = {
  id: 'u-session', email: 'session@example.com', name: 'Session User',
  method: 'normal', archived: false, appleId: null,
};

// Real frontendSessionAuth runs — sign a token exactly like the frontend does
// (payload.user.id, HS256, shared JWT_SECRET).
const sessionHeader = () => ({
  Authorization: `Bearer ${jwt.sign(
    { user: { id: SESSION_USER.id, email: SESSION_USER.email } },
    ENV.JWT_SECRET,
    { expiresIn: '10m' },
  )}`,
});

beforeEach(() => {
  vi.clearAllMocks();
  pm.findUnique.mockResolvedValue(SESSION_USER);
  pm.update.mockImplementation(async ({ data }: any) => ({ ...SESSION_USER, ...data }));
});

describe('POST /oauth/link — requires a session and session-owned target', () => {
  it('returns 401 without a session (regression: route was unauthenticated)', async () => {
    const res = await request(app)
      .post('/oauth/link')
      .send({ userId: SESSION_USER.id, provider: 'apple', socialId: 'sid', accessToken: 'tok' });

    expect(res.status).toBe(401);
    expect(pm.update).not.toHaveBeenCalled();
  });

  it('returns 403 when the body targets a different user', async () => {
    const res = await request(app)
      .post('/oauth/link')
      .set(sessionHeader())
      .send({ userId: 'u-victim', provider: 'apple', socialId: 'sid', accessToken: 'tok' });

    expect(res.status).toBe(403);
    expect(pm.update).not.toHaveBeenCalled();
  });

  it('links the session user when body userId matches the session', async () => {
    const res = await request(app)
      .post('/oauth/link')
      .set(sessionHeader())
      .send({ userId: SESSION_USER.id, provider: 'apple', socialId: 'sid', accessToken: 'tok' });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(pm.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: SESSION_USER.id }, data: { method: 'apple' } }),
    );
  });
});

describe('POST /oauth/unlink — requires a session and session-owned target', () => {
  it('returns 401 without a session (regression: route was unauthenticated)', async () => {
    const res = await request(app)
      .post('/oauth/unlink')
      .send({ userId: SESSION_USER.id, provider: 'apple' });

    expect(res.status).toBe(401);
    expect(pm.update).not.toHaveBeenCalled();
  });

  it('returns 403 when the body targets a different user', async () => {
    const res = await request(app)
      .post('/oauth/unlink')
      .set(sessionHeader())
      .send({ userId: 'u-victim', provider: 'google' });

    expect(res.status).toBe(403);
    expect(pm.update).not.toHaveBeenCalled();
  });

  it('unlinks the session user when body userId matches the session', async () => {
    const res = await request(app)
      .post('/oauth/unlink')
      .set(sessionHeader())
      .send({ userId: SESSION_USER.id, provider: 'google' });

    expect(res.status).toBe(200);
    expect(pm.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: SESSION_USER.id }, data: { method: 'normal' } }),
    );
  });
});
