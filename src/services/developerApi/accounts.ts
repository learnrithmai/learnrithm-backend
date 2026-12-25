/**
 * Developer dashboard accounts: sign-up, sign-in and browser sessions.
 *
 *  - Passwords are hashed with Argon2id (library defaults: 64 MiB, 3 passes,
 *    4 lanes) and never logged or returned.
 *  - A session is a random `lrn_dash_…` token sent as a bearer header; only
 *    its SHA-256 is stored. Changing the password ends every session.
 *  - Sign-in and sign-up are rate limited per IP and per email, and a wrong
 *    email costs the same time as a wrong password.
 *  - A new self-serve account starts on `credits` billing with no balance
 *    (unless a trial is configured), so signing up never grants free AI spend.
 */
import crypto from 'node:crypto';
import argon2 from 'argon2';
import { RateLimiterMemory } from 'rate-limiter-flexible';
import { escapeHtml } from '@/services/telegramBot';
import { sendAlert } from '@/services/monitoring/alerts';
import { DEV_LIMITS, signupEnabled, signupTrialUsd } from './config';
import { DevApiError } from './guard';
import { devStore, newId, type DevAccount, type Partner } from './store';

export const DASH_PREFIX = 'lrn_dash_';

const signupPerIp = new RateLimiterMemory({ keyPrefix: 'dev_signup_ip', points: 5, duration: 3600 });
const loginPerIp = new RateLimiterMemory({ keyPrefix: 'dev_login_ip', points: 20, duration: 900 });
const loginPerEmail = new RateLimiterMemory({ keyPrefix: 'dev_login_email', points: 8, duration: 900 });
// Argon2 uses 64 MiB per hash: cap how many run at once so a burst of logins can't exhaust memory.
const MAX_HASHES = 4;
let hashing = 0;

async function limited(limiter: RateLimiterMemory, key: string): Promise<void> {
  try {
    await limiter.consume(key);
  } catch (rejection) {
    if (rejection instanceof Error) throw rejection;
    const retry = Math.max(1, Math.ceil(((rejection as { msBeforeNext?: number }).msBeforeNext ?? 1000) / 1000));
    throw new DevApiError(429, 'too_many_attempts', 'Too many attempts. Please wait a few minutes and try again.', retry);
  }
}

async function withHashSlot<T>(work: () => Promise<T>): Promise<T> {
  if (hashing >= MAX_HASHES) throw new DevApiError(429, 'busy', 'We are busy right now. Please try again in a moment.', 2);
  hashing += 1;
  try {
    return await work();
  } finally {
    hashing -= 1;
  }
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}
function accountIdFor(email: string): string {
  return `acct_${crypto.createHash('sha256').update(normalizeEmail(email)).digest('hex').slice(0, 32)}`;
}
function sha256(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

// Verified against when the email has no account, so both cases take as long.
let decoy: Promise<string> | null = null;
function decoyHash(): Promise<string> {
  if (!decoy) decoy = argon2.hash(crypto.randomBytes(24).toString('hex'));
  return decoy;
}

async function startSession(account: DevAccount, now = Date.now()): Promise<{ token: string; expires_at: string }> {
  const token = `${DASH_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
  const expiresAt = now + DEV_LIMITS.dashSessionTtlSec * 1000;
  await devStore().createSession({ _id: sha256(token), accountId: account._id, partnerId: account.partnerId, createdAt: now, expiresAt });
  return { token, expires_at: new Date(expiresAt).toISOString() };
}

export interface SignupInput {
  email: string;
  password: string;
  name: string;
  company: string;
  country?: string | null;
}

export async function signup(input: SignupInput, ip: string): Promise<{ account: DevAccount; partner: Partner; session: { token: string; expires_at: string } }> {
  if (!signupEnabled()) throw new DevApiError(403, 'signup_closed', 'Sign-up is by invitation right now. Contact Learnrithm to get access.');
  await limited(signupPerIp, ip);
  const email = normalizeEmail(input.email);
  const store = devStore();
  const id = accountIdFor(email);
  if (await store.getAccount(id)) throw new DevApiError(409, 'email_in_use', 'An account with this email already exists. Sign in instead.');

  const passwordHash = await withHashSlot(() => argon2.hash(input.password));
  const partner = await store.createPartner({
    name: input.company,
    email,
    country: input.country ?? null,
    billingMode: 'credits',
    dailyMessageCap: 1000,
    perUserDailyCap: 50,
  });
  const now = Date.now();
  const account: DevAccount = { _id: id, email, name: input.name, passwordHash, partnerId: partner._id, createdAt: now, lastLoginAt: now };
  if (!(await store.createAccount(account))) {
    // Lost a race with a second sign-up for the same email.
    await store.updatePartner(partner._id, { enabled: false });
    throw new DevApiError(409, 'email_in_use', 'An account with this email already exists. Sign in instead.');
  }
  const trial = signupTrialUsd();
  if (trial > 0) {
    await store.credit({ _id: newId('grant'), partnerId: partner._id, type: 'grant', amountMicros: Math.round(trial * 1_000_000), provider: 'admin', note: 'Welcome credit', at: now });
  }
  sendAlert(`🧩 <b>Developer API</b>\nNew developer sign-up: <b>${escapeHtml(input.company)}</b> (${escapeHtml(email)}${input.country ? `, ${escapeHtml(input.country)}` : ''}).`);
  return { account, partner: (await store.getPartner(partner._id)) ?? partner, session: await startSession(account, now) };
}

export async function login(emailInput: string, password: string, ip: string): Promise<{ account: DevAccount; session: { token: string; expires_at: string } }> {
  const email = normalizeEmail(emailInput);
  await limited(loginPerIp, ip);
  await limited(loginPerEmail, email);
  const store = devStore();
  const account = await store.getAccount(accountIdFor(email));
  const ok = await withHashSlot(async () => {
    try {
      return await argon2.verify(account?.passwordHash ?? (await decoyHash()), password);
    } catch {
      return false;
    }
  });
  if (!account || !ok) throw new DevApiError(401, 'invalid_login', 'Wrong email or password.');
  const now = Date.now();
  const patch: Partial<DevAccount> = { lastLoginAt: now };
  // Keep stored hashes on the current settings as they change over time.
  if (argon2.needsRehash(account.passwordHash)) patch.passwordHash = await withHashSlot(() => argon2.hash(password));
  await store.updateAccount(account._id, patch);
  return { account, session: await startSession(account, now) };
}

export async function changePassword(account: DevAccount, current: string, next: string): Promise<{ token: string; expires_at: string }> {
  await limited(loginPerEmail, account.email);
  const ok = await withHashSlot(() => argon2.verify(account.passwordHash, current).catch(() => false));
  if (!ok) throw new DevApiError(401, 'invalid_login', 'Your current password is wrong.');
  const passwordHash = await withHashSlot(() => argon2.hash(next));
  const store = devStore();
  await store.updateAccount(account._id, { passwordHash });
  await store.deleteSessionsFor(account._id);
  return startSession({ ...account, passwordHash });
}

export async function resolveSession(token: string): Promise<{ account: DevAccount; partner: Partner; sessionId: string } | null> {
  if (!token.startsWith(DASH_PREFIX) || token.length > 120) return null;
  const store = devStore();
  const sessionId = sha256(token);
  const session = await store.getSession(sessionId);
  if (!session || session.expiresAt <= Date.now()) return null;
  const [account, partner] = await Promise.all([store.getAccount(session.accountId), store.getPartner(session.partnerId)]);
  if (!account || !partner) return null;
  return { account, partner, sessionId };
}

export async function logout(sessionId: string): Promise<void> {
  await devStore().deleteSession(sessionId);
}
