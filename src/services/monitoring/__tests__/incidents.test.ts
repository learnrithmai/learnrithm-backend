import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const sent: string[] = [];
vi.mock('@/services/telegramBot', () => ({
  sendTelegramMessage: vi.fn(async (text: string) => {
    sent.push(text);
    return { sent: true };
  }),
  escapeHtml: (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
}));

import { IncidentStore, buildRecord, shapeOf, stackFrames, reproCurl, PERSISTENT_COUNT, MAX_SAMPLES, MAX_INCIDENTS, INCIDENT_TTL_MS } from '../incidents';
import { incidentStore } from '../context';
import { responseWatcher } from '../errorWatch';
import { errorHandler } from '@/middleware/errorHandler';
import monitorApi, { monitorKeyValid } from '@/routes/api/v2/monitorApi';

const KEY = 'k'.repeat(32);

describe('record building never leaks values', () => {
  const rec = buildRecord({
    kind: 'http_5xx',
    requestId: 'req_abc12345',
    method: 'post',
    path: '/api/v2/course/65f1a2b3c4d5e6f7a8b9c0d1/topic/3?token=SECRETQ',
    query: { token: 'SECRETQ', page: '2' },
    body: { email: 'peter@x.com', password: 'hunter2', items: [{ score: 99, tags: ['a'] }], 'peter@x.com': true },
    headers: { 'user-agent': 'okhttp/4.9', 'x-app-version': '2.3.1', 'x-platform': 'android', authorization: 'Bearer SECRETTOKEN', 'content-type': 'application/json; charset=utf-8' },
    userId: '65f1a2b3c4d5e6f7a8b9c0d1',
    status: 500,
    error: Object.assign(new Error('Cannot read x of peter@x.com token=SECRETTOKEN'), {
      stack: 'Error: x\n    at fn (/app/src/services/quiz.ts:42:7)\n    at x (/app/node_modules/express/lib/router.js:1:1)\n    at y (node:internal/process:1:1)\n    at z (/app/src/controllers/q.ts:9:3)',
    }),
  });
  const json = JSON.stringify(rec);

  it('drops every value', () => {
    for (const secret of ['peter@x.com', 'hunter2', 'SECRETQ', 'SECRETTOKEN', '99']) expect(json).not.toContain(secret);
  });
  it('keeps the useful shape', () => {
    expect(rec.route).toBe('/api/v2/course/:id/topic/:n');
    expect(rec.query).toEqual(['token', 'page']);
    expect(rec.bodyShape).toEqual({ email: 'string', password: 'string', items: [{ score: 'number', tags: ['string'] }], '<key>': 'boolean' });
    expect(rec.headers).toEqual({ appVersion: '2.3.1', platform: 'android', ua: 'android-okhttp', contentType: 'application/json' });
    expect(rec.error?.stack).toEqual(['src/services/quiz.ts:42', 'src/controllers/q.ts:9']);
    expect(rec.repro).toContain('curl -X POST "https://backend.learnrithm.com/api/v2/course/:id/topic/:n?token=<token>&page=<page>"');
    expect(rec.repro).toContain('"email":"<string>"');
  });
  it('shape helpers', () => {
    expect(shapeOf([1, 2])).toEqual(['number']);
    expect(stackFrames(undefined)).toBeUndefined();
    expect(reproCurl('GET', '/x', undefined, undefined)).not.toContain('-d');
  });
});

describe('incident grouping', () => {
  const rec = (msg: string, route = '/a') => buildRecord({ kind: 'http_5xx', method: 'GET', path: route, status: 500, error: new Error(msg) });
  it('groups by route+message, caps samples, marks persistent', () => {
    const s = new IncidentStore();
    for (let i = 0; i < PERSISTENT_COUNT; i++) s.add(rec(`timeout after ${i}ms`), 1000 + i);
    s.add(rec('other'), 2000);
    expect(s.incidents.size).toBe(2);
    const big = s.list('all', 3000).find((i) => i.count === PERSISTENT_COUNT)!;
    expect(big.persistent).toBe(true);
    expect(big.samples).toHaveLength(MAX_SAMPLES);
    expect(s.list('persistent', 3000)).toHaveLength(1);
    expect(s.list('open', 2000 + 2 * 3_600_000)).toHaveLength(0);
  });
  it('expires by TTL and caps the count', () => {
    const s = new IncidentStore();
    for (let i = 0; i < MAX_INCIDENTS + 5; i++) s.add(rec('x', `/r${'abcdefghij'[i % 10]}${i}`), i);
    expect(s.incidents.size).toBe(MAX_INCIDENTS);
    s.prune(MAX_INCIDENTS + 5 + INCIDENT_TTL_MS + 1);
    expect(s.incidents.size).toBe(0);
  });
  it('notes + dirty tracking + merge', () => {
    const s = new IncidentStore();
    const inc = s.add(rec('boom'));
    expect(s.takeDirty()).toHaveLength(1);
    expect(s.takeDirty()).toHaveLength(0);
    s.note(inc.id, 'PR #12');
    expect(s.takeDirty()[0].notes[0].text).toBe('PR #12');
    const t = new IncidentStore();
    t.merge(inc);
    expect(t.incidents.get(inc.id)?.count).toBe(1);
  });
});

describe('monitor API auth + test-error end to end', () => {
  const app = express();
  app.use(responseWatcher);
  app.use(express.json());
  app.use('/api/v2/internal/monitor', monitorApi);
  app.use(errorHandler as any);

  beforeEach(() => {
    sent.length = 0;
    process.env.TELEGRAM_BOT_TOKEN = 't';
    process.env.TELEGRAM_SIGNUP_CHAT_ID = '1';
  });
  afterEach(() => {
    delete process.env.MONITOR_API_KEY;
  });

  it('constant-time key check', () => {
    expect(monitorKeyValid(KEY, KEY)).toBe(true);
    expect(monitorKeyValid('nope', KEY)).toBe(false);
    expect(monitorKeyValid(KEY, undefined)).toBe(false);
  });
  it('404s without a configured key, or with a wrong key', async () => {
    expect((await request(app).get('/api/v2/internal/monitor/incidents').set('x-monitor-key', KEY)).status).toBe(404);
    process.env.MONITOR_API_KEY = KEY;
    expect((await request(app).get('/api/v2/internal/monitor/incidents')).status).toBe(404);
    expect((await request(app).post('/api/v2/internal/monitor/test-error').set('x-monitor-key', 'wrong')).status).toBe(404);
    expect((await request(app).post('/api/v2/internal/monitor/notify').send({ text: 'x' })).status).toBe(404);
  });
  it('test-error → 500 with X-Request-Id, incident recorded, alert carries the request id', async () => {
    process.env.MONITOR_API_KEY = KEY;
    const res = await request(app).post('/api/v2/internal/monitor/test-error').set('x-monitor-key', KEY).send({ a: 'secretvalue' });
    expect(res.status).toBe(500);
    const rid = res.headers['x-request-id'];
    expect(rid).toMatch(/^req_/);
    await new Promise((r) => setTimeout(r, 10));
    const list = await request(app).get('/api/v2/internal/monitor/incidents?status=open').set('x-monitor-key', KEY);
    expect(list.status).toBe(200);
    const inc = list.body.incidents.find((i: any) => i.title.includes('test-error'));
    expect(inc.samples[0].requestId).toBe(rid);
    expect(inc.samples[0].error.name).toBe('MonitorTestError');
    expect(inc.samples[0].bodyShape).toEqual({ a: 'string' });
    expect(JSON.stringify(inc)).not.toContain('secretvalue');
    expect(sent.some((t) => t.includes(rid))).toBe(true);

    const note = await request(app).post(`/api/v2/internal/monitor/incidents/${inc.id}/note`).set('x-monitor-key', KEY).send({ text: 'investigating' });
    expect(note.body.notes[0].text).toBe('investigating');
    const n = await request(app).post('/api/v2/internal/monitor/notify').set('x-monitor-key', KEY).send({ text: '<b>fixed</b>' });
    expect(n.body.ok).toBe(true);
    expect(sent.at(-1)).toContain('&lt;b&gt;fixed');
    expect(incidentStore.incidents.size).toBeGreaterThan(0);
  });
});
