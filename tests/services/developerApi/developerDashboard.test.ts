/** Developer dashboard: sign-up, sign-in (Argon2id), sessions and self-serve keys. */
import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ai = vi.hoisted(() => ({ chatCompletion: vi.fn(), streamChatCompletion: vi.fn() }));
vi.mock('@/services/openai/openaiService', () => ({ default: ai }));
const alerts = vi.hoisted(() => ({ sendAlert: vi.fn() }));
vi.mock('@/services/monitoring/alerts', () => alerts);
vi.mock('@/utils/paystackUtils', () => ({ paystackService: { initializeTransaction: vi.fn(), verifyTransaction: vi.fn() } }));
vi.mock('@/config/db/prisma', () => ({ default: {}, prisma: {} }));
const mail = vi.hoisted(() => ({ sendVerificationEmail: vi.fn(async () => undefined), sendPasswordResetEmail: vi.fn(async () => undefined), sendWelcomeEmail: vi.fn(async () => undefined), sendCreditsEmail: vi.fn(async () => undefined), sendWebhookChangedEmail: vi.fn(async () => undefined), dashboardUrl: () => 'https://developers.learnrithm.com' }));
vi.mock('@/services/developerApi/emails', () => mail);

import { createDeveloperRouter } from '@/routes/developers';
import { resetGuards } from '@/services/developerApi/guard';
import { createMemoryStore, setDevStore, type DevStore } from '@/services/developerApi/store';

const DASH = 'https://developers.learnrithm.com';
let app: express.Express;
let store: DevStore;
let n = 0;
const ip = () => `203.0.113.${(n % 250) + 1}`;

const signupBody = (over: Record<string, unknown> = {}) => ({ email: `dev${n}@brightpath.test`, password: 'correct horse battery', name: 'Ada Dev', company: 'BrightPath', country: 'us', ...over });
const post = (path: string, body: unknown, token?: string) => {
  const r = request(app).post(`/developers/dashboard${path}`).set('cf-connecting-ip', ip()).set('Origin', DASH);
  return (token ? r.set('Authorization', `Bearer ${token}`) : r).send(body as object);
};
const get = (path: string, token: string) => request(app).get(`/developers/dashboard${path}`).set('Authorization', `Bearer ${token}`);
async function account(over: Record<string, unknown> = {}) {
  const res = await post('/signup', signupBody(over));
  expect(res.status).toBe(201);
  // Confirm the email, as the developer would from the link, so keys and payments are open.
  const link = mail.sendVerificationEmail.mock.calls.at(-1) as unknown as [string, string, string];
  expect((await post('/verify-email', { token: link[2] })).status).toBe(200);
  return { token: res.body.token as string, partnerId: res.body.partner.id as string, email: res.body.account.email as string };
}

beforeEach(() => {
  n += 1;
  vi.clearAllMocks();
  resetGuards();
  store = createMemoryStore();
  setDevStore(store);
  delete process.env.DEVELOPER_SIGNUP_ENABLED;
  delete process.env.DEVELOPER_SIGNUP_TRIAL_USD;
  ai.chatCompletion.mockResolvedValue({ content: 'ok', model: 'x', usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } });
  app = express();
  app.set('trust proxy', true);
  app.use(createDeveloperRouter());
});

describe('sign-up and sign-in', () => {
  it('stores an Argon2id hash, never the password, and starts with no free spend', async () => {
    const { token, partnerId, email } = await account({ email: `  Dev${n}@BrightPath.test ` });
    expect(email).toBe(`dev${n}@brightpath.test`);
    const stored = JSON.stringify([...(store as any).c.accounts.docs.values()]);
    expect(stored).toContain('$argon2id$');
    expect(stored).not.toContain('correct horse battery');
    expect(JSON.stringify([...(store as any).c.sessions.docs.values()])).not.toContain(token);
    const partner = await store.getPartner(partnerId);
    expect(partner).toMatchObject({ billingMode: 'credits', balanceMicros: 0, country: 'US', enabled: true });
    const me = await get('/me', token);
    expect(me.body.account.email).toBe(email);
    expect(JSON.stringify(me.body)).not.toContain('argon2');
    expect(alerts.sendAlert).toHaveBeenCalledTimes(1);
  });

  it('rejects weak passwords, a missing country, duplicate emails and closed sign-up', async () => {
    expect((await post('/signup', signupBody({ password: 'short' }))).status).toBe(400);
    const noCountry = await post('/signup', signupBody({ country: undefined }));
    expect(noCountry.status).toBe(400);
    expect(noCountry.body.error.message).toContain('country');
    expect((await post('/signup', signupBody({ country: 'Nigeria' }))).status).toBe(400);
    await account();
    expect((await post('/signup', signupBody())).body.error.code).toBe('email_in_use');
    process.env.DEVELOPER_SIGNUP_ENABLED = 'false';
    expect((await post('/signup', signupBody({ email: 'new@x.test' }))).body.error.code).toBe('signup_closed');
  });

  it('signs in with the right password only, with one error for both wrong cases', async () => {
    const { email } = await account();
    const good = await post('/login', { email: email.toUpperCase(), password: 'correct horse battery' });
    expect(good.status).toBe(200);
    expect(good.body.token).toMatch(/^lrn_dash_/);
    const wrongPass = await post('/login', { email, password: 'wrong password!' });
    const wrongEmail = await post('/login', { email: 'nobody@x.test', password: 'correct horse battery' });
    expect(wrongPass.status).toBe(401);
    // The same answer for both, apart from the id of each request.
    const { request_id: a, ...first } = wrongEmail.body.error;
    const { request_id: c, ...second } = wrongPass.body.error;
    expect(first).toEqual(second);
    expect(a).not.toBe(c);
  });

  it('locks sign-in for an email after repeated failures', async () => {
    const { email } = await account();
    for (let i = 0; i < 8; i++) await post('/login', { email, password: `bad password ${i}` });
    const res = await post('/login', { email, password: 'correct horse battery' });
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('too_many_attempts');
  });

  it('ends sessions on logout and on password change', async () => {
    const { token, email } = await account();
    const second = (await post('/login', { email, password: 'correct horse battery' })).body.token;
    const changed = await post('/password', { current: 'correct horse battery', next: 'a brand new passphrase' }, token);
    expect(changed.status).toBe(200);
    expect((await get('/me', token)).status).toBe(401);
    expect((await get('/me', second)).status).toBe(401);
    expect((await get('/me', changed.body.token)).status).toBe(200);
    await post('/logout', {}, changed.body.token);
    expect((await get('/me', changed.body.token)).status).toBe(401);
    expect((await post('/login', { email, password: 'a brand new passphrase' })).status).toBe(200);
  });
});

describe('access', () => {
  it('needs a dashboard session; API keys and widget tokens do not work here', async () => {
    const { token } = await account();
    const key = (await post('/keys', { name: 'server' }, token)).body.key as string;
    expect((await request(app).get('/developers/dashboard/me')).status).toBe(401);
    expect((await get('/me', key)).status).toBe(401);
    // …and a dashboard session is not an API key.
    expect((await request(app).post('/developers/v1/chat').set('Authorization', `Bearer ${token}`).send({ message: 'hi', user: 'u' })).status).toBe(401);
  });

  it('answers CORS for the dashboard site only', async () => {
    const ok = await request(app).options('/developers/dashboard/login').set('Origin', DASH).set('Access-Control-Request-Method', 'POST');
    expect(ok.headers['access-control-allow-origin']).toBe(DASH);
    const other = await request(app).options('/developers/dashboard/login').set('Origin', 'https://evil.example').set('Access-Control-Request-Method', 'POST');
    expect(other.headers['access-control-allow-origin']).toBeUndefined();
    const api = await request(app).options('/developers/v1/chat').set('Origin', DASH).set('Access-Control-Request-Method', 'POST');
    expect(api.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('cannot change caps, billing mode or the enabled flag from the dashboard', async () => {
    const { token, partnerId } = await account();
    expect((await request(app).patch('/developers/dashboard/settings').set('Authorization', `Bearer ${token}`).send({ dailyMessageCap: 999999 })).status).toBe(400);
    expect((await request(app).patch('/developers/dashboard/settings').set('Authorization', `Bearer ${token}`).send({ billingMode: 'free' })).status).toBe(400);
    const ok = await request(app).patch('/developers/dashboard/settings').set('Authorization', `Bearer ${token}`).send({ allowedOrigins: ['https://brightpath.test/app'], widgetColor: '#0269e0' });
    expect(ok.body.allowed_origins).toEqual(['https://brightpath.test']);
    expect((await store.getPartner(partnerId))!.billingMode).toBe('credits');
  });
});

describe('keys', () => {
  it('creates a key with an expiry, shows it once, and revokes only its own', async () => {
    const a = await account();
    const made = await post('/keys', { name: 'prod', expires_in_days: 90 }, a.token);
    expect(made.status).toBe(201);
    expect(made.body.key).toMatch(/^lrn_live_/);
    expect(Date.parse(made.body.expires_at)).toBeGreaterThan(Date.now() + 89 * 86_400_000);
    const list = await get('/keys', a.token);
    expect(list.body.keys).toHaveLength(1);
    expect(JSON.stringify(list.body)).not.toContain(made.body.key);

    n += 1;
    const b = await account();
    const steal = await request(app).delete(`/developers/dashboard/keys/${made.body.id}`).set('Authorization', `Bearer ${b.token}`);
    expect(steal.status).toBe(404);
    expect((await get('/keys', b.token)).body.keys).toHaveLength(0);

    const revoke = await request(app).delete(`/developers/dashboard/keys/${made.body.id}`).set('Authorization', `Bearer ${a.token}`);
    expect(revoke.body.status).toBe('revoked');
  });

  it('caps active keys, and a new account cannot spend until it is funded', async () => {
    const { token, partnerId } = await account();
    let key = '';
    for (let i = 0; i < 10; i++) key = (await post('/keys', { name: `k${i}` }, token)).body.key;
    expect((await post('/keys', { name: 'one too many' }, token)).body.error.code).toBe('too_many_keys');

    const chat = () => request(app).post('/developers/v1/chat').set('Authorization', `Bearer ${key}`).send({ message: 'hi', user: 'stu_1' });
    expect((await chat()).status).toBe(402);
    await store.credit({ _id: 'grant_t', partnerId, type: 'grant', amountMicros: 1_000_000, provider: 'admin', note: null, at: Date.now() });
    expect((await chat()).status).toBe(200);
    expect((await get('/usage', token)).body.total.messages).toBe(1);
    expect((await get('/logs', token)).body.logs).toHaveLength(1);
    expect((await get('/users', token)).body.users[0].id).toBe('stu_1');
    expect((await get('/balance', token)).body.balance_usd).toBeLessThan(1);

    const preview = await post('/widget-session', {}, token);
    expect(preview.body.token).toMatch(/^lrn_sess_/);
  });
});
