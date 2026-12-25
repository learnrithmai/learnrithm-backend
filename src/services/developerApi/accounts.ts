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
import { sendPasswordResetEmail, sendVerificationEmail, sendWelcomeEmail } from './emails';
import { devStore, newId, type DevAccount, type EmailToken, type Partner } from './store';

export const DASH_PREFIX = 'lrn_dash_';

const signupPerIp = new RateLimiterMemory({ keyPrefix: 'dev_signup_ip', points: 5, duration: 3600 });
const loginPerIp = new RateLimiterMemory({ keyPrefix: 'dev_login_ip', points: 20, duration: 900 });
const loginPerEmail = new RateLimiterMemory({ keyPrefix: 'dev_login_email', points: 8, duration: 900 });
const resetPerIp = new RateLimiterMemory({ keyPrefix: 'dev_reset_ip', points: 6, duration: 3600 });
const resetPerEmail = new RateLimiterMemory({ keyPrefix: 'dev_reset_email', points: 3, duration: 3600 });
const verifyPerAccount = new RateLimiterMemory({ keyPrefix: 'dev_verify_acct', points: 4, duration: 3600 });
const tokenPerIp = new RateLimiterMemory({ keyPrefix: 'dev_token_ip', points: 20, duration: 900 });
const VERIFY_TTL_MS = 24 * 3_600_000;
const RESET_TTL_MS = 3_600_000;

/** For tests: forget who has been rate limited. */
export function resetAccountLimits(): void {
  for (const limiter of [signupPerIp, loginPerIp, loginPerEmail, resetPerIp, resetPerEmail, verifyPerAccount, tokenPerIp]) {
    (limiter as unknown as { _memoryStorage: { _storage: Record<string, unknown> } })._memoryStorage._storage = {};
  }
}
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
  country: string;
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
    country: input.country,
    billingMode: 'credits',
    dailyMessageCap: 1000,
    perUserDailyCap: 50,
  });
  const now = Date.now();
  const account: DevAccount = { _id: id, email, name: input.name, passwordHash, partnerId: partner._id, createdAt: now, lastLoginAt: now, emailVerifiedAt: null };
  if (!(await store.createAccount(account))) {
    // Lost a race with a second sign-up for the same email.
    await store.updatePartner(partner._id, { enabled: false });
    throw new DevApiError(409, 'email_in_use', 'An account with this email already exists. Sign in instead.');
  }
  const trial = signupTrialUsd();
  if (trial > 0) {
    await store.credit({ _id: newId('grant'), partnerId: partner._id, type: 'grant', amountMicros: Math.round(trial * 1_000_000), provider: 'admin', note: 'Welcome credit', at: now });
  }
  sendAlert(`🧩 <b>Developer API</b>\nNew developer sign-up: <b>${escapeHtml(input.company)}</b> (${escapeHtml(email)}, ${escapeHtml(input.country)}).`);
  void sendVerificationEmail(email, input.name, await issueEmailToken(account._id, 'verify', VERIFY_TTL_MS, now));
  return { account, partner: (await store.getPartner(partner._id)) ?? partner, session: await startSession(account, now) };
}

// ── Email confirmation and password reset ───────────────────────────────────
export const isEmailVerified = (account: DevAccount): boolean => account.emailVerifiedAt === undefined || account.emailVerifiedAt !== null;

/** Used before anything that creates credentials or takes money. */
export function requireVerifiedEmail(account: DevAccount): void {
  if (!isEmailVerified(account)) throw new DevApiError(403, 'email_not_verified', 'Confirm your email address first. We sent you a link; you can ask for a new one from the dashboard.');
}

async function issueEmailToken(accountId: string, kind: EmailToken['kind'], ttlMs: number, now = Date.now()): Promise<string> {
  const token = crypto.randomBytes(32).toString('base64url');
  const { emailTokens } = devStore().colls;
  // A new link replaces the older ones of the same kind.
  await emailTokens.deleteMany({ accountId, kind });
  await emailTokens.insert({ _id: sha256(token), accountId, kind, createdAt: now, expiresAt: now + ttlMs, usedAt: null } satisfies EmailToken);
  return token;
}

/** Marks the token used and returns its account, or throws. One generic message for unknown, expired and used links. */
async function redeemEmailToken(token: string, kind: EmailToken['kind'], ip: string): Promise<DevAccount> {
  await limited(tokenPerIp, ip);
  const invalid = new DevApiError(400, 'invalid_link', 'This link is not valid any more. Ask for a new one.');
  if (typeof token !== 'string' || token.length < 20 || token.length > 100) throw invalid;
  const store = devStore();
  // Atomic: of two requests with the same link, only one finds it unused.
  const row = (await store.colls.emailTokens.findAndModify({ _id: sha256(token), kind, usedAt: null, expiresAt: { $gt: Date.now() } }, { $set: { usedAt: Date.now() } })) as EmailToken | null;
  if (!row) throw invalid;
  const account = await store.getAccount(row.accountId);
  if (!account) throw invalid;
  return account;
}

export async function verifyEmail(token: string, ip: string): Promise<DevAccount> {
  const account = await redeemEmailToken(token, 'verify', ip);
  const emailVerifiedAt = Date.now();
  await devStore().updateAccount(account._id, { emailVerifiedAt });
  // The address is now known to be theirs: this is when the founder's welcome goes out, once.
  if (!isEmailVerified(account)) {
    const partner = await devStore().getPartner(account.partnerId);
    void sendWelcomeEmail(account.email, account.name, partner?.name ?? 'your app');
  }
  return { ...account, emailVerifiedAt };
}

export async function resendVerification(account: DevAccount): Promise<void> {
  if (isEmailVerified(account)) return;
  await limited(verifyPerAccount, account._id);
  void sendVerificationEmail(account.email, account.name, await issueEmailToken(account._id, 'verify', VERIFY_TTL_MS));
}

/** Always succeeds from the caller's point of view, so it cannot be used to find out which emails have accounts. */
export async function requestPasswordReset(emailInput: string, ip: string): Promise<void> {
  const email = normalizeEmail(emailInput);
  await limited(resetPerIp, ip);
  try {
    await resetPerEmail.consume(email);
  } catch {
    return; // Quietly: a limit per email must not reveal that the email is known.
  }
  // Not awaited, so the answer takes the same time whether or not the account exists.
  void (async () => {
    const account = await devStore().getAccount(accountIdFor(email));
    if (account) await sendPasswordResetEmail(account.email, account.name, await issueEmailToken(account._id, 'reset', RESET_TTL_MS));
  })().catch(() => undefined);
}

export async function resetPassword(token: string, next: string, ip: string): Promise<{ token: string; expires_at: string }> {
  const account = await redeemEmailToken(token, 'reset', ip);
  const passwordHash = await withHashSlot(() => argon2.hash(next));
  const store = devStore();
  // Using the link proves the inbox is theirs, so the address counts as confirmed too.
  const emailVerifiedAt = account.emailVerifiedAt ?? Date.now();
  await store.updateAccount(account._id, { passwordHash, emailVerifiedAt });
  await store.deleteSessionsFor(account._id);
  await store.colls.emailTokens.deleteMany({ accountId: account._id, kind: 'reset' });
  return startSession({ ...account, passwordHash, emailVerifiedAt });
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
