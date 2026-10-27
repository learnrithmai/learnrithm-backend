/**
 * Regression tests for the Apple OAuth account-takeover chain (dd remediation).
 *
 * Contract under test:
 * 1. /oauth/apple/callback derives the identity email ONLY from the
 *    cryptographically verified identity token. A spoofed `email` in the
 *    request body must never drive user matching, auto-linking, or account
 *    creation.
 * 2. /oauth/apple/private-email must never issue tokens for an EXISTING
 *    account without a verified Apple identity token bound to that account.
 *
 * Evidence: rsift appraisal finding "Unauthenticated Apple-OAuth
 * account takeover chain" (client-email-over-token trust at the callback and
 * email-only login on the private-email path).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import express from 'express';

vi.hoisted(() => {
  // appleOAuthConfig.appId defaults to the production bundle id; keep the env
  // explicit so the test is self-contained.
  process.env.APPLE_APP_ID = process.env.APPLE_APP_ID || 'com.learnrithm.learnrithmai';
});

vi.mock('@/config/db/prisma', () => ({
  default: {
    user: {
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
      create: vi.fn(),
    },
  },
}));
vi.mock('apple-signin-auth', () => ({
  default: { verifyIdToken: vi.fn() },
}));
vi.mock('@/utils/tokenUtils', () => ({
  generateAuthTokens: vi.fn().mockResolvedValue({ accessToken: 'at', refreshToken: 'rt' }),
}));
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
import appleSignin from 'apple-signin-auth';
import { generateAuthTokens } from '@/utils/tokenUtils';
import {
  handleAppleCallback,
  handleAppleWithPrivateEmail,
} from '@/controllers/oauth-controller';

const app = express();
app.use(express.json());
app.post('/oauth/apple/callback', handleAppleCallback as any);
app.post('/oauth/apple/private-email', handleAppleWithPrivateEmail as any);

const pm = prisma.user as any;
const verifyIdToken = appleSignin.verifyIdToken as unknown as ReturnType<typeof vi.fn>;
const generateTokens = generateAuthTokens as unknown as ReturnType<typeof vi.fn>;

// What Apple's verified token says: the ATTACKER's own Apple ID and email.
const ATTACKER_SUB = 'attacker-apple-sub-001';
const ATTACKER_TOKEN_EMAIL = 'attacker@icloud.com';
// The victim the attacker is trying to take over.
const VICTIM_EMAIL = 'victim@example.com';

const TOKEN_PAYLOAD = {
  sub: ATTACKER_SUB,
  email: ATTACKER_TOKEN_EMAIL,
  iss: 'https://appleid.apple.com',
  aud: 'com.learnrithm.learnrithmai',
  exp: Math.floor(Date.now() / 1000) + 600,
};

beforeEach(() => {
  vi.clearAllMocks();
  verifyIdToken.mockResolvedValue({ ...TOKEN_PAYLOAD });
});

describe('POST /oauth/apple/callback — identity email from verified token only', () => {
  it('ignores a spoofed body email for account matching (matches on token email)', async () => {
    pm.findFirst.mockResolvedValue(null); // no user bound to attacker's Apple ID
    pm.findUnique.mockResolvedValue(null); // no user with token email
    pm.create.mockResolvedValue({
      id: 'u-new', email: ATTACKER_TOKEN_EMAIL, name: 'Attacker', appleId: ATTACKER_SUB,
    });

    const res = await request(app)
      .post('/oauth/apple/callback')
      .send({
        identityToken: 'valid-jws',
        user: ATTACKER_SUB,
        email: VICTIM_EMAIL, // spoofed — attacker claims the victim's address
        name: 'Attacker',
      });

    expect(res.status).toBe(200);
    // The email lookup MUST use the verified token email, never the body email.
    const findUniqueArg = pm.findUnique.mock.calls[0][0];
    expect(findUniqueArg.where.email).toBe(ATTACKER_TOKEN_EMAIL);
    expect(findUniqueArg.where.email).not.toBe(VICTIM_EMAIL);
    // A new account is created with the token email, not the spoofed one.
    expect(pm.create.mock.calls[0][0].data.email).toBe(ATTACKER_TOKEN_EMAIL);
    expect(pm.create.mock.calls[0][0].data.email).not.toBe(VICTIM_EMAIL);
  });

  it('auto-links and logs in only via the verified token email (spoofed email cannot claim the victim)', async () => {
    pm.findFirst.mockResolvedValue(null); // attacker's Apple ID is unbound
    // Only a user whose email equals the VERIFIED token email exists.
    pm.findUnique.mockResolvedValue({
      id: 'u-token-owner', email: ATTACKER_TOKEN_EMAIL, name: 'Token Owner',
      method: 'normal', archived: false, appleId: null,
    });
    pm.update.mockResolvedValue({
      id: 'u-token-owner', email: ATTACKER_TOKEN_EMAIL, name: 'Token Owner',
      method: 'apple', appleId: ATTACKER_SUB,
    });

    const res = await request(app)
      .post('/oauth/apple/callback')
      .send({
        identityToken: 'valid-jws',
        user: ATTACKER_SUB,
        email: VICTIM_EMAIL, // spoofed
      });

    expect(res.status).toBe(200);
    // Linking happened for the token-email owner only.
    expect(pm.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'u-token-owner' },
        data: expect.objectContaining({ appleId: ATTACKER_SUB }),
      }),
    );
    // Tokens were issued exactly once — for the verified match.
    expect(generateTokens).toHaveBeenCalledTimes(1);
    expect(generateTokens.mock.calls[0][0].id).toBe('u-token-owner');
  });

  it('returns 202 needsEmail when the token has no email — body email must not become identity', async () => {
    verifyIdToken.mockResolvedValue({ ...TOKEN_PAYLOAD, email: undefined });
    pm.findFirst.mockResolvedValue(null);
    pm.findUnique.mockResolvedValue(null);

    const res = await request(app)
      .post('/oauth/apple/callback')
      .send({
        identityToken: 'valid-jws',
        user: ATTACKER_SUB,
        email: VICTIM_EMAIL, // previously this would be adopted as identity
      });

    expect(res.status).toBe(202);
    expect(res.body.needsEmail).toBe(true);
    // No identity matching or creation happened off the body email.
    expect(pm.findUnique).not.toHaveBeenCalled();
    expect(pm.create).not.toHaveBeenCalled();
  });

  it('rejects an identity token whose sub does not match the body user', async () => {
    const res = await request(app)
      .post('/oauth/apple/callback')
      .send({ identityToken: 'valid-jws', user: 'someone-elses-sub' });

    expect(res.status).toBe(400);
    expect(pm.findFirst).not.toHaveBeenCalled();
  });
});

describe('POST /oauth/apple/private-email — no login without a verified Apple credential', () => {
  const EXISTING = {
    id: 'u-existing', email: ATTACKER_TOKEN_EMAIL, name: 'Existing',
    method: 'apple', appleId: ATTACKER_SUB, archived: false,
  };

  it('refuses to log into an existing apple-method account on email alone (the takeover leg)', async () => {
    pm.findFirst.mockResolvedValue(EXISTING);

    const res = await request(app)
      .post('/oauth/apple/private-email')
      .send({ appleId: ATTACKER_SUB, email: ATTACKER_TOKEN_EMAIL });

    expect(res.status).toBe(401);
    expect(generateTokens).not.toHaveBeenCalled();
  });

  it('logs into an existing account only with a verified token bound to that account', async () => {
    pm.findFirst.mockResolvedValue(EXISTING);
    pm.update.mockResolvedValue(EXISTING);

    const res = await request(app)
      .post('/oauth/apple/private-email')
      .send({
        appleId: ATTACKER_SUB,
        email: ATTACKER_TOKEN_EMAIL,
        identityToken: 'valid-jws',
      });

    expect(res.status).toBe(200);
    expect(res.body.userData.tokens).toBeDefined();
    expect(generateTokens).toHaveBeenCalledTimes(1);
  });

  it('rejects a token whose sub does not match the body appleId', async () => {
    verifyIdToken.mockResolvedValue({ ...TOKEN_PAYLOAD, sub: 'different-sub' });

    const res = await request(app)
      .post('/oauth/apple/private-email')
      .send({ appleId: ATTACKER_SUB, email: ATTACKER_TOKEN_EMAIL, identityToken: 'valid-jws' });

    expect(res.status).toBe(401);
    expect(generateTokens).not.toHaveBeenCalled();
  });

  it('still allows brand-new account creation without a credential (mobile client compat)', async () => {
    pm.findFirst.mockResolvedValue(null);
    pm.findUnique.mockResolvedValue(null);
    pm.create.mockResolvedValue({
      id: 'u-new', email: ATTACKER_TOKEN_EMAIL, name: 'New', appleId: null,
    });

    const res = await request(app)
      .post('/oauth/apple/private-email')
      .send({ appleId: ATTACKER_SUB, email: ATTACKER_TOKEN_EMAIL, name: 'New' });

    expect(res.status).toBe(200);
    expect(pm.create.mock.calls[0][0].data.email).toBe(ATTACKER_TOKEN_EMAIL);
    // No verified token presented → no Apple ID bound to the fresh account.
    expect(pm.create.mock.calls[0][0].data.appleId).toBeUndefined();
  });
});
