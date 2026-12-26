/** Email confirmation, password reset, credit holds and partner webhooks. */
import crypto from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ai = vi.hoisted(() => ({ chatCompletion: vi.fn(), streamChatCompletion: vi.fn() }));
vi.mock('@/services/openai/openaiService', () => ({ default: ai }));
vi.mock('@/services/monitoring/alerts', () => ({ sendAlert: vi.fn() }));
vi.mock('@/utils/paystackUtils', () => ({ paystackService: { initializeTransaction: vi.fn(), verifyTransaction: vi.fn() } }));
vi.mock('@/config/db/prisma', () => ({ default: {}, prisma: {} }));
vi.mock('@/services/fileService', () => ({ extractTextFromFile: vi.fn() }));
const mail = vi.hoisted(() => ({ sendVerificationEmail: vi.fn(async () => undefined), sendPasswordResetEmail: vi.fn(async () => undefined), sendWelcomeEmail: vi.fn(async () => undefined), sendCreditsEmail: vi.fn(async () => undefined), sendWebhookChangedEmail: vi.fn(async () => undefined), dashboardUrl: () => 'https://developers.learnrithm.com' }));
vi.mock('@/services/developerApi/emails', () => mail);

import { createDeveloperRouter } from '@/routes/developers';
import { resetAccountLimits } from '@/services/developerApi/accounts';
import { handlePolarCreditOrder } from '@/services/developerApi/billing';
import { resetGuards } from '@/services/developerApi/guard';
import { createMemoryStore, setDevStore, type DevStore } from '@/services/developerApi/store';
import { parseWebhookUrl, resetWebhookState, setWebhookTransport, signWebhook } from '@/services/developerApi/webhooks';

const DASH = 'https://developers.learnrithm.com';
const ADMIN = { 'x-admin-key': 'test-jwt-secret-key' };
let app: express.Express;
let store: DevStore;
let n = 0;
const sent: Array<{ url: string; headers: Record<string, string>; body: any; raw: string }> = [];
let answer: () => { ok: boolean; httpStatus: number | null; error: string | null } = () => ({ ok: true, httpStatus: 200, error: null });

const post = (path: string, body: unknown, token?: string) => {
  const r = request(app).post(`/developers/dashboard${path}`).set('cf-connecting-ip', `203.0.113.${(n % 250) + 1}`).set('Origin', DASH);
  return (token ? r.set('Authorization', `Bearer ${token}`) : r).send(body as object);
};
const get = (path: string, token: string) => request(app).get(`/developers/dashboard${path}`).set('Authorization', `Bearer ${token}`);
const lastLink = (fn: typeof mail.sendVerificationEmail) => (fn.mock.calls.at(-1) as unknown as [string, string, string])[2];
const settled = () => new Promise((r) => setTimeout(r, 20));

async function signup(email = `dev${n}@brightpath.test`) {
  const res = await post('/signup', { email, password: 'correct horse battery', name: 'Ada Dev', company: 'BrightPath', country: 'US' });
  expect(res.status).toBe(201);
  return { token: res.body.token as string, partnerId: res.body.partner.id as string, email };
}
async function verified() {
  const a = await signup();
  await post('/verify-email', { token: lastLink(mail.sendVerificationEmail) });
  return a;
}

beforeEach(() => {
  n += 1;
  vi.clearAllMocks();
  resetGuards();
  resetAccountLimits();
  resetWebhookState();
  sent.length = 0;
  answer = () => ({ ok: true, httpStatus: 200, error: null });
  setWebhookTransport(async (url, headers, raw) => {
    sent.push({ url, headers, body: JSON.parse(raw), raw });
    return answer();
  }, true);
  store = createMemoryStore();
  setDevStore(store);
  app = express();
  app.use(createDeveloperRouter());
  ai.chatCompletion.mockResolvedValue({ content: 'An answer.\nNEXT_TOPICS: A\nWEAK_TOPICS:', model: 'x', usage: { prompt_tokens: 400, completion_tokens: 200, total_tokens: 600 } });
});

describe('email confirmation', () => {
  it('holds back keys, payments and webhooks until the email is confirmed', async () => {
    const a = await signup();
    expect(mail.sendVerificationEmail).toHaveBeenCalledWith(a.email, 'Ada Dev', expect.any(String));
    expect((await get('/me', a.token)).body.account.email_verified).toBe(false);
    for (const [path, body] of [['/keys', { name: 'k' }], ['/billing/checkout', { amount_usd: 10 }], ['/webhook', { url: 'https://partner.example.org/hook' }]] as const) {
      const res = await post(path, body, a.token);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('email_not_verified');
    }
    // Reading is allowed, so a new developer can look around first.
    expect((await get('/usage', a.token)).status).toBe(200);
    expect((await post('/verify-email', { token: lastLink(mail.sendVerificationEmail) })).body).toEqual({ verified: true, email: a.email });
    expect((await get('/me', a.token)).body.account.email_verified).toBe(true);
    expect((await post('/keys', { name: 'k' }, a.token)).status).toBe(201);
  });

  it('accepts a link once, and never a wrong, old or other-purpose one', async () => {
    const a = await signup();
    const token = lastLink(mail.sendVerificationEmail);
    expect((await post('/verify-email', { token: token.slice(0, -2) + 'zz' })).body.error.code).toBe('invalid_link');
    expect((await post('/password/reset', { token, password: 'a brand new password' })).body.error.code).toBe('invalid_link');
    // A newer link replaces the older one.
    await post('/verify-email/resend', {}, a.token);
    const newer = lastLink(mail.sendVerificationEmail);
    expect(newer).not.toBe(token);
    expect((await post('/verify-email', { token })).status).toBe(400);
    expect((await post('/verify-email', { token: newer })).status).toBe(200);
    expect((await post('/verify-email', { token: newer })).status).toBe(400);
    // Only the hash of a link is stored.
    expect(JSON.stringify(await store.colls.emailTokens.find({}))).not.toContain(newer);
  });

  it('expires a link after a day and limits how often a new one can be sent', async () => {
    const a = await signup();
    const row = (await store.colls.emailTokens.find({}))[0];
    await store.colls.emailTokens.findAndModify({ _id: row._id }, { $set: { expiresAt: Date.now() - 1 } });
    expect((await post('/verify-email', { token: lastLink(mail.sendVerificationEmail) })).status).toBe(400);
    const statuses = [];
    for (let i = 0; i < 6; i++) statuses.push((await post('/verify-email/resend', {}, a.token)).status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(4);
    expect(statuses.at(-1)).toBe(429);
  });

  it('treats accounts made before confirmation existed as confirmed', async () => {
    const a = await signup();
    const { emailVerifiedAt: _dropped, ...legacy } = (await store.colls.accounts.find({}))[0];
    await store.colls.accounts.deleteMany({ _id: legacy._id });
    await store.colls.accounts.insert(legacy as typeof legacy & { _id: string });
    expect((await get('/me', a.token)).body.account.email_verified).toBe(true);
  });
});

describe('password reset', () => {
  it('answers the same for a known and an unknown email, and only emails the known one', async () => {
    const a = await verified();
    const known = await post('/password/forgot', { email: a.email.toUpperCase() });
    const unknown = await post('/password/forgot', { email: 'nobody@nowhere.test' });
    await settled();
    expect(known.status).toBe(200);
    expect(unknown.body).toEqual(known.body);
    expect(mail.sendPasswordResetEmail).toHaveBeenCalledTimes(1);
    expect(mail.sendPasswordResetEmail).toHaveBeenCalledWith(a.email, 'Ada Dev', expect.any(String));
  });

  it('sets a new password once, signs every old session out and refuses the link afterwards', async () => {
    const a = await verified();
    await post('/password/forgot', { email: a.email });
    await settled();
    const token = lastLink(mail.sendPasswordResetEmail);
    expect((await post('/password/reset', { token, password: 'short' })).status).toBe(400);
    expect((await post('/verify-email', { token })).status).toBe(400);
    const done = await post('/password/reset', { token, password: 'a brand new password' });
    expect(done.status).toBe(200);
    expect(done.body.token).toMatch(/^lrn_dash_/);
    expect((await get('/me', a.token)).status).toBe(401);
    expect((await get('/me', done.body.token)).status).toBe(200);
    expect((await post('/password/reset', { token, password: 'another new password' })).body.error.code).toBe('invalid_link');
    expect((await post('/login', { email: a.email, password: 'correct horse battery' })).status).toBe(401);
    expect((await post('/login', { email: a.email, password: 'a brand new password' })).status).toBe(200);
  });

  it('stops sending after three requests for one email in an hour, without saying so', async () => {
    const a = await verified();
    const statuses = [];
    for (let i = 0; i < 5; i++) statuses.push((await post('/password/forgot', { email: a.email })).status);
    await settled();
    expect(statuses).toEqual([200, 200, 200, 200, 200]);
    expect(mail.sendPasswordResetEmail).toHaveBeenCalledTimes(3);
  });

  it('confirms the email of an unconfirmed account that resets its password', async () => {
    const a = await signup();
    await post('/password/forgot', { email: a.email });
    await settled();
    const done = await post('/password/reset', { token: lastLink(mail.sendPasswordResetEmail), password: 'a brand new password' });
    expect((await get('/me', done.body.token)).body.account.email_verified).toBe(true);
  });
});

describe('credits given by configuration', () => {
  it('credits each entry once, however often it is applied, and ignores bad entries', async () => {
    const a = await verified();
    const accountId = (await store.colls.accounts.find({}))[0]._id;
    const { applyConfiguredGrants } = await import('@/services/developerApi/billing');
    const config = `${accountId}=10=launch-check; acct_${'0'.repeat(32)}=5=ghost; ${accountId}=5000=too-much; not-an-entry; ${accountId}=-3=negative; ${accountId}=2=bad label!`;
    expect(await applyConfiguredGrants(config)).toBe(1);
    expect(await applyConfiguredGrants(config)).toBe(0);
    expect((await store.getPartner(a.partnerId))!.balanceMicros).toBe(10_000_000);
    expect((await get('/balance', a.token)).body.transactions[0]).toMatchObject({ type: 'grant', amount_usd: 10, note: 'Credit: launch-check' });
    // A new label is a new grant.
    expect(await applyConfiguredGrants(`${accountId}=1.5=second`)).toBe(1);
    expect((await store.getPartner(a.partnerId))!.balanceMicros).toBe(11_500_000);
    expect(await applyConfiguredGrants('')).toBe(0);
  });
});

describe('credit holds', () => {
  it('never lets parallel requests take the balance below zero', async () => {
    const made = (await request(app).post('/developers/admin/partners').set(ADMIN).send({ name: 'Tight', billingMode: 'credits' })).body;
    await store.adjustBalance(made.partner.id, 20_000); // two cents: room for two holds, not eight
    let low = Infinity;
    ai.chatCompletion.mockImplementation(async () => {
      low = Math.min(low, (await store.getPartner(made.partner.id))!.balanceMicros);
      await new Promise((r) => setTimeout(r, 15));
      return { content: 'ok', model: 'x', usage: { prompt_tokens: 400, completion_tokens: 200, total_tokens: 600 } };
    });
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => request(app).post('/developers/v1/chat').set('Authorization', `Bearer ${made.api_key.key}`).send({ user: `u${i}`, message: 'hi' })));
    const ok = results.filter((r) => r.status === 200).length;
    expect(ok).toBeGreaterThanOrEqual(1);
    expect(ok).toBeLessThanOrEqual(2);
    expect(results.filter((r) => r.status === 402)).toHaveLength(8 - ok);
    expect(low).toBeGreaterThanOrEqual(0);
    // Each served call cost 500 micro-dollars; every hold was given back.
    expect((await store.getPartner(made.partner.id))!.balanceMicros).toBe(20_000 - ok * 500);
  });
});

describe('webhooks', () => {
  const HOOK = 'https://partner.example.org/learnrithm/hook';

  it('refuses addresses that are not a public https site', () => {
    for (const bad of ['http://partner.example.org/h', 'https://localhost/h', 'https://127.0.0.1/h', 'https://10.0.0.5/h', 'https://[::1]/h', 'https://169.254.169.254/latest/meta-data', 'https://intranet/h', 'https://db.internal/h', 'https://user:pw@partner.example.org/h', 'https://partner.example.org:22/h', 'https://backend.learnrithm.com/developers/admin/partners', 'ftp://partner.example.org', 'javascript:alert(1)', 'not a url']) {
      expect(() => parseWebhookUrl(bad), bad).toThrow();
    }
    expect(parseWebhookUrl('https://partner.example.org/h#frag').toString()).toBe('https://partner.example.org/h');
  });

  it('shows the signing secret once, signs every delivery, and lets the partner check it', async () => {
    const a = await verified();
    const set = await post('/webhook', { url: HOOK }, a.token);
    expect(set.body.secret).toMatch(/^whsec_/);
    // Changing the address keeps the secret and does not show it again; nothing stored is the secret itself.
    expect((await post('/webhook', { url: HOOK + '2' }, a.token)).body.secret).toBeNull();
    expect(JSON.stringify(await store.getPartner(a.partnerId))).not.toContain(set.body.secret);
    expect(JSON.stringify((await get('/webhook', a.token)).body)).not.toContain('whsec_');
    expect(JSON.stringify((await get('/me', a.token)).body)).not.toMatch(/whsec_|webhookSecret/);

    const test = await post('/webhook/test', {}, a.token);
    expect(test.body).toMatchObject({ delivered: true, http_status: 200 });
    const d = sent[0];
    expect(d.url).toBe(HOOK + '2');
    expect(d.body).toMatchObject({ type: 'ping', id: expect.stringMatching(/^evt_/) });
    // What a partner does on their server: recompute the signature over id.timestamp.body.
    const key = Buffer.from(set.body.secret.slice(6), 'base64');
    const expected = 'v1,' + crypto.createHmac('sha256', key).update(`${d.headers['webhook-id']}.${d.headers['webhook-timestamp']}.${d.raw}`).digest('base64');
    expect(d.headers['webhook-signature']).toBe(expected);
    expect(signWebhook(set.body.secret, d.headers['webhook-id'], Number(d.headers['webhook-timestamp']), d.raw)).toBe(expected);

    // Rotating gives a new secret, and deliveries are signed with it from then on.
    const rotated = (await post('/webhook/rotate', {}, a.token)).body.secret;
    expect(rotated).not.toBe(set.body.secret);
    await post('/webhook/test', {}, a.token);
    expect(sent[1].headers['webhook-signature']).toBe(signWebhook(rotated, sent[1].headers['webhook-id'], Number(sent[1].headers['webhook-timestamp']), sent[1].raw));
  });

  it('retries a failed delivery with the same event id and records the outcome', async () => {
    const a = await verified();
    await post('/webhook', { url: HOOK }, a.token);
    let calls = 0;
    answer = () => (++calls < 3 ? { ok: false, httpStatus: 500, error: 'HTTP 500' } : { ok: true, httpStatus: 200, error: null });
    await handlePolarCreditOrder({ id: 'ord_w1', net_amount: 2500, currency: 'usd', metadata: { purpose: 'developer_credits', partnerId: a.partnerId } });
    await settled();
    expect(sent).toHaveLength(3);
    expect(new Set(sent.map((s) => s.headers['webhook-id'])).size).toBe(1);
    expect(sent[0].body).toMatchObject({ type: 'credits.added', data: { amount_usd: 25, provider: 'polar' } });
    const list = (await get('/webhook', a.token)).body.deliveries;
    expect(list[0]).toMatchObject({ type: 'credits.added', status: 'delivered', attempts: 3, http_status: 200 });
    // Giving up after three tries is recorded as failed.
    answer = () => ({ ok: false, httpStatus: null, error: 'connect ECONNREFUSED' });
    expect((await post('/webhook/test', {}, a.token)).body).toMatchObject({ delivered: false, error: 'connect ECONNREFUSED' });
  });

  it('tells the partner when a course is ready or has failed', async () => {
    const a = await verified();
    await post('/webhook', { url: HOOK }, a.token);
    const key = (await post('/keys', { name: 'k' }, a.token)).body.key;
    await store.adjustBalance(a.partnerId, 5_000_000);
    const outline = { title: 'T', modules: [{ title: 'M', lessons: [{ title: 'L', concept: 'C' }] }] };
    const lessons = { lessons: [{ content: 'Lesson body that is long enough to be kept by the parser. '.repeat(2), key_points: ['a'] }] };
    const reply = (b: unknown) => ({ content: JSON.stringify(b), model: 'x', usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } });
    ai.chatCompletion.mockReset();
    ai.chatCompletion.mockResolvedValueOnce(reply(outline)).mockResolvedValueOnce(reply(lessons)).mockResolvedValue({ content: 'not json', model: 'x' });
    const first = await request(app).post('/developers/v1/courses').set('Authorization', `Bearer ${key}`).send({ user: 's1', topic: 'Algebra', num_modules: 1, lessons_per_module: 1 });
    await vi.waitFor(() => expect(sent.some((s) => s.body.type === 'course.ready')).toBe(true));
    expect(sent.find((s) => s.body.type === 'course.ready')!.body.data).toMatchObject({ course_id: first.body.course_id, user_id: 's1', title: 'T', lessons_total: 1 });
    const second = await request(app).post('/developers/v1/courses').set('Authorization', `Bearer ${key}`).send({ user: 's2', topic: 'Algebra' });
    await vi.waitFor(() => expect(sent.some((s) => s.body.type === 'course.failed')).toBe(true));
    expect(sent.find((s) => s.body.type === 'course.failed')!.body.data).toMatchObject({ course_id: second.body.course_id, error: { code: 'upstream_error' } });
  });

  it('warns once when credits run low, and sends nothing once the webhook is removed', async () => {
    const a = await verified();
    await post('/webhook', { url: HOOK }, a.token);
    const key = (await post('/keys', { name: 'k' }, a.token)).body.key;
    await store.adjustBalance(a.partnerId, 500_000);
    const chat = () => request(app).post('/developers/v1/chat').set('Authorization', `Bearer ${key}`).send({ user: 's', message: 'hi' });
    await chat();
    await chat();
    await settled();
    expect(sent.filter((s) => s.body.type === 'credits.low')).toHaveLength(1);
    expect(sent[0].body.data.balance_usd).toBeCloseTo(0.4995, 4);
    expect((await request(app).delete('/developers/dashboard/webhook').set('Origin', DASH).set('Authorization', `Bearer ${a.token}`)).body).toEqual({ removed: true });
    await handlePolarCreditOrder({ id: 'ord_w2', net_amount: 500, currency: 'usd', metadata: { purpose: 'developer_credits', partnerId: a.partnerId } });
    await settled();
    expect(sent.some((s) => s.body.type === 'credits.added')).toBe(false);
    expect((await post('/webhook/test', {}, a.token)).body.error.code).toBe('no_webhook');
  });

  it("keeps one partner's webhook and deliveries away from another's", async () => {
    const a = await verified();
    await post('/webhook', { url: HOOK }, a.token);
    await post('/webhook/test', {}, a.token);
    n += 1;
    const b = await verified();
    const other = (await get('/webhook', b.token)).body;
    expect(other).toMatchObject({ url: null, has_secret: false, deliveries: [] });
  });
});

describe('webhooks with an API key, and choosing events', () => {
  const settle = () => new Promise((r) => setTimeout(r, 30));
  async function partnerWithKey() {
    const a = await verified();
    const partner = (await store.getPartner(a.partnerId))!;
    const made = await post('/keys', { name: 'server' }, a.token);
    expect(made.status).toBe(201);
    return { partner, token: a.token, key: { Authorization: `Bearer ${made.body.key}` } };
  }

  it('sets the address and the events with a key, gives the secret once, and tells the owner', async () => {
    const { key, partner } = await partnerWithKey();
    const empty = (await request(app).get('/developers/v1/webhook').set(key)).body;
    expect(empty).toMatchObject({ url: null, has_secret: false });
    expect(empty.events.find((e: any) => e.type === 'course.ready')).toMatchObject({ subscribed: true });

    const set = await request(app).post('/developers/v1/webhook').set(key).send({ url: 'https://partner.example.org/hooks', events: ['course.ready', 'credits.low'] });
    expect(set.status).toBe(200);
    expect(set.body).toMatchObject({ url: 'https://partner.example.org/hooks', subscribed_events: ['course.ready', 'credits.low'] });
    expect(set.body.secret).toMatch(/^whsec_/);
    await settle();
    expect(mail.sendWebhookChangedEmail).toHaveBeenCalledTimes(1);
    expect(mail.sendWebhookChangedEmail.mock.calls[0][2]).toBe('https://partner.example.org/hooks');

    // Changing only the events keeps the address and the secret, and sends no new alert.
    const again = await request(app).post('/developers/v1/webhook').set(key).send({ events: '*' });
    expect(again.body).toMatchObject({ url: 'https://partner.example.org/hooks', secret: null });
    expect(again.body.subscribed_events).toContain('exam.submitted');
    await settle();
    expect(mail.sendWebhookChangedEmail).toHaveBeenCalledTimes(1);
    const view = (await request(app).get('/developers/v1/webhook').set(key)).body;
    expect(view).toMatchObject({ url: 'https://partner.example.org/hooks', has_secret: true });
    expect(JSON.stringify(view)).not.toContain('whsec_');
    expect((await store.getPartner(partner._id))!.webhookSecret).not.toContain(set.body.secret.slice(6));

    expect((await request(app).post('/developers/v1/webhook/rotate').set(key).send({})).body.secret).toMatch(/^whsec_/);
    expect((await request(app).delete('/developers/v1/webhook').set(key)).body).toEqual({ removed: true });
    expect((await request(app).get('/developers/v1/webhook').set(key)).body.url).toBeNull();
    expect((await request(app).post('/developers/v1/webhook/test').set(key).send({})).body.error.code).toBe('no_webhook');
  });

  it('refuses bad input, internal addresses, and callers without a secret key', async () => {
    const { key } = await partnerWithKey();
    for (const body of [{}, { events: ['course.ready'] }, { url: 'http://partner.example.org/h' }, { url: 'https://127.0.0.1/h' }, { url: 'https://partner.example.org/h', events: ['made.up'] }, { url: 'https://partner.example.org/h', events: 'some' }, { url: 'https://partner.example.org/h', extra: 1 }]) {
      const res = await request(app).post('/developers/v1/webhook').set(key).send(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect((await request(app).get('/developers/v1/webhook')).status).toBe(401);
    expect((await request(app).post('/developers/v1/webhook').send({ url: 'https://partner.example.org/h' })).status).toBe(401);
    // A browser cannot do it, even with the key.
    expect((await request(app).post('/developers/v1/webhook').set(key).set('Origin', 'https://evil.example').send({ url: 'https://partner.example.org/h' })).status).toBe(403);
    expect((await request(app).get('/developers/v1/webhook').set(key)).body.url).toBeNull();
  });

  it('sends only the events an account subscribed to, and always the test event', async () => {
    const { key, partner, token } = await partnerWithKey();
    await request(app).post('/developers/v1/webhook').set(key).send({ url: 'https://partner.example.org/hooks', events: ['course.ready'] });
    const { emitWebhook } = await import('@/services/developerApi/webhooks');
    sent.length = 0;
    emitWebhook(partner._id, 'course.ready', { course_id: 'c1' });
    emitWebhook(partner._id, 'credits.low', { balance_usd: 0.5 });
    emitWebhook(partner._id, 'exam.submitted', { exam_id: 'e1' });
    await settle();
    expect(sent.map((e) => e.body.type)).toEqual(['course.ready']);
    expect((await request(app).post('/developers/v1/webhook/test').set(key).send({})).body.delivered).toBe(true);
    expect(sent.map((e) => e.body.type)).toEqual(['course.ready', 'ping']);
    // The dashboard changes the same choice.
    const fromDash = await post('/webhook', { events: ['credits.low', 'credits.exhausted'] }, token);
    expect(fromDash.body.subscribed_events).toEqual(['credits.low', 'credits.exhausted']);
    emitWebhook(partner._id, 'course.ready', { course_id: 'c2' });
    emitWebhook(partner._id, 'credits.low', { balance_usd: 0.4 });
    await settle();
    expect(sent.map((e) => e.body.type)).toEqual(['course.ready', 'ping', 'credits.low']);
    // Another account's key sees and changes nothing of this one.
    const b = await signup(`other${n}@brightpath.test`);
    await post('/verify-email', { token: lastLink(mail.sendVerificationEmail) });
    const otherKey = { Authorization: `Bearer ${(await post('/keys', { name: 'server' }, b.token)).body.key}` };
    expect((await request(app).get('/developers/v1/webhook').set(otherKey)).body.url).toBeNull();
  });
});
