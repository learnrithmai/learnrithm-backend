import { describe, it, expect, vi, beforeEach } from 'vitest';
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

import {
  ingestBrowserBatch, buildBrowserRecord, parseFrames, topFrameKey, pageRoute, parseUa, noiseReason,
  flushBrowserAlerts, __resetBrowserErrors, PER_IP_PER_MIN, MAX_EVENTS_PER_BATCH, type ClientBatch,
} from '../browserErrors';
import { recordFingerprint } from '../incidents';
import { incidentStore } from '../context';
import { alertLimiter } from '../alerts';
import clientErrors, { allowedOrigin, CLIENT_ERRORS_PATH } from '@/routes/api/v2/clientErrors';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const STACK = [
  'TypeError: Cannot read properties of undefined (reading \'map\')',
  '    at QuizList (https://app.learnrithm.com/_next/static/chunks/app/quiz/page-3f2a9c1b7d8e4f60.js?dpl=abc:1:2345)',
  '    at renderWithHooks (https://app.learnrithm.com/_next/static/chunks/framework-0123456789abcdef.js:9:100)',
].join('\n');

function batch(over: Partial<ClientBatch> = {}, ev: Record<string, unknown> = {}): ClientBatch {
  return {
    v: 1, build: 'abc1234', userId: '65f1a2b3c4d5e6f7a8b9c0d1', viewportWidth: 390, online: true,
    events: [{ source: 'error', name: 'TypeError', message: "Cannot read properties of undefined (reading 'map')", stack: STACK, route: '/quiz/65f1a2b3c4d5e6f7a8b9c0d1?code=SECRETCODE', breadcrumbs: ['nav /dashboard', 'click button "Start quiz"'], ...ev } as any],
    ...over,
  };
}

beforeEach(() => {
  __resetBrowserErrors();
  incidentStore.incidents.clear();
  sent.length = 0;
  (alertLimiter as any).sent = [];
  process.env.TELEGRAM_BOT_TOKEN = 't';
  process.env.TELEGRAM_ALERTS_CHAT_ID = 'c';
});

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('validation and limits', () => {
  it('rejects bad json, unknown fields, too many events, oversize bodies', () => {
    expect(ingestBrowserBatch('{nope', { ip: '1.1.1.1', ua: UA }).dropped['bad-json']).toBe(1);
    expect(ingestBrowserBatch({ ...batch(), extra: 1 }, { ip: '1.1.1.1', ua: UA }).dropped.invalid).toBe(1);
    const many = batch();
    many.events = Array.from({ length: MAX_EVENTS_PER_BATCH + 1 }, () => many.events[0]);
    expect(ingestBrowserBatch(many, { ip: '1.1.1.1', ua: UA }).dropped.invalid).toBe(1);
    expect(ingestBrowserBatch('x'.repeat(17_000), { ip: '1.1.1.1', ua: UA }).dropped['too-large']).toBe(1);
    expect(ingestBrowserBatch(JSON.stringify(batch()), { ip: '1.1.1.1', ua: UA }).accepted).toBe(1);
  });

  it('rate limits per IP (30/min) and recovers after a minute', () => {
    const b = batch();
    b.events = Array.from({ length: 10 }, (_, i) => ({ ...b.events[0], message: `err ${i}` }));
    let accepted = 0;
    for (let i = 0; i < 5; i++) accepted += ingestBrowserBatch(b, { ip: '2.2.2.2', ua: UA }, 1_000).accepted;
    expect(accepted).toBe(PER_IP_PER_MIN);
    expect(ingestBrowserBatch(b, { ip: '3.3.3.3', ua: UA }, 1_000).accepted).toBe(10);
    expect(ingestBrowserBatch(b, { ip: '2.2.2.2', ua: UA }, 62_000).accepted).toBe(10);
  });
});

describe('sanitization', () => {
  it('never leaks emails, tokens, query strings or ids', () => {
    const rec = buildBrowserRecord(batch({}, {
      message: 'Failed for peter@x.com with token=abc.def eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig at https://app.learnrithm.com/a?key=SECRETQ id 65f1a2b3c4d5e6f7a8b9c0d1',
      breadcrumbs: ['click "peter@x.com"', 'nav /course/65f1a2b3c4d5e6f7a8b9c0d1?x=SECRETQ'],
    }).events[0], batch(), UA);
    const json = JSON.stringify({ ...rec, userId: undefined }); // userId is the (opaque) logged-in id, kept on purpose
    for (const s of ['peter@x.com', 'abc.def', 'eyJhbGci', 'SECRETQ', 'SECRETCODE', '65f1a2b3c4d5e6f7a8b9c0d1', 'dpl=abc']) expect(json).not.toContain(s);
    expect(rec.route).toBe('/quiz/:id');
    expect(rec.error?.stack?.[0]).toBe('/_next/static/chunks/app/quiz/page-3f2a9c1b7d8e4f60.js:1:2345');
    expect(rec.browser).toMatchObject({ browser: 'Chrome', os: 'Windows', viewport: 'mobile', build: 'abc1234', source: 'error' });
  });

  it('drops a user id that is not an opaque id', () => {
    expect(buildBrowserRecord(batch().events[0], batch({ userId: 'peter@x.com' }), UA).userId).toBeUndefined();
  });

  it('routes, UA families', () => {
    expect(pageRoute('https://app.learnrithm.com/course/123456/topic/abc?x=1#h')).toBe('/course/:n/topic/abc');
    expect(parseUa('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605 Version/17 Mobile/15E148 Safari/604')).toEqual({ browser: 'Safari', os: 'iOS' });
    expect(parseFrames('fn@https://app.learnrithm.com/_next/x.js:3:4\n')[0]).toMatchObject({ file: '/_next/x.js', line: 3, col: 4, inApp: true });
  });
});

describe('fingerprinting', () => {
  it('groups by message + top in-app frame, ignoring chunk hash, column and ids', () => {
    const a = buildBrowserRecord(batch().events[0], batch(), UA);
    const b = buildBrowserRecord({ ...batch().events[0], route: '/quiz/other', stack: STACK.replace('3f2a9c1b7d8e4f60', 'aaaaaaaabbbbbbbb').replace(':1:2345', ':1:9999') }, batch(), UA);
    const c = buildBrowserRecord({ ...batch().events[0], message: 'Something else' }, batch(), UA);
    expect(recordFingerprint(a)).toBe(recordFingerprint(b));
    expect(recordFingerprint(a)).not.toBe(recordFingerprint(c));
    expect(topFrameKey(parseFrames(STACK))).toBe('/_next/static/chunks/app/quiz/page.js:1');
  });
});

describe('noise filter', () => {
  const b = batch();
  const ev = (o: Record<string, unknown>) => ({ ...b.events[0], ...o }) as any;
  it.each([
    [ev({ stack: 'at x (chrome-extension://abc/content.js:1:1)' }), UA, 'extension'],
    [ev({ stack: 'x@moz-extension://abc/c.js:1:1' }), UA, 'extension'],
    [ev({ message: 'ResizeObserver loop completed with undelivered notifications.' }), UA, 'resize-observer'],
    [ev({ message: 'Script error.', stack: undefined }), UA, 'script-error'],
    [ev({ name: 'AbortError', message: 'The user aborted a request.' }), UA, 'abort'],
    [ev({ message: 'x' }), 'Mozilla/5.0 (compatible; Googlebot/2.1)', 'bot'],
    [ev({ message: 'x' }), 'Mozilla/5.0 HeadlessChrome/120', 'bot'],
  ])('%#', (e, ua, why) => expect(noiseReason(e, b, ua)).toBe(why));
  it('network errors are noise only while navigating away / offline', () => {
    expect(noiseReason(ev({ message: 'Failed to fetch' }), { unloading: true }, UA)).toBe('network-on-navigation');
    expect(noiseReason(ev({ message: 'Failed to fetch' }), { online: true }, UA)).toBeNull();
  });
});

describe('incidents + alerts', () => {
  it('records a browser incident and alerts once per fingerprint per 15 min with user counts', async () => {
    ingestBrowserBatch(batch(), { ip: '4.4.4.4', ua: UA }, 0);
    for (let i = 0; i < 3; i++) ingestBrowserBatch(batch({ userId: `user${i}` }), { ip: '4.4.4.4', ua: UA }, 1000 + i);
    await flush();
    const list = incidentStore.list('all', 10_000);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ kind: 'browser', count: 4 });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('🌐 <b>Web browser error</b>');
    expect(sent[0]).toContain('/quiz/:id');
    expect(sent[0]).toContain('1 user affected');
    flushBrowserAlerts(16 * 60_000);
    await flush();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain('3× in the last 15 min · 3 users affected');
  });

  it('sends a spike alert', async () => {
    for (let i = 0; i < 6; i++) {
      const b = batch();
      b.events = Array.from({ length: 10 }, (_, j) => ({ ...b.events[0], message: `boom ${i}-${j}` }));
      ingestBrowserBatch(b, { ip: `9.9.9.${i}`, ua: UA }, 5000);
    }
    await flush();
    expect(sent.some((s) => s.includes('Web browser error spike'))).toBe(true);
  });
});

describe('HTTP route', () => {
  const app = express();
  app.use(clientErrors);
  it('answers 204 to anything, with CORS only for web app origins', async () => {
    const ok = await request(app).post(CLIENT_ERRORS_PATH).set('Origin', 'https://app.learnrithm.com').set('User-Agent', UA).set('Content-Type', 'text/plain').send(JSON.stringify(batch()));
    expect(ok.status).toBe(204);
    expect(ok.headers['access-control-allow-origin']).toBe('https://app.learnrithm.com');
    expect(incidentStore.list('all')).toHaveLength(1);
    const evil = await request(app).post(CLIENT_ERRORS_PATH).set('Origin', 'https://evil.com').set('User-Agent', UA).send(JSON.stringify(batch({ userId: 'x2' })));
    expect(evil.status).toBe(204);
    expect(evil.headers['access-control-allow-origin']).toBeUndefined();
    const big = await request(app).post(CLIENT_ERRORS_PATH).set('Origin', 'https://app.learnrithm.com').set('Content-Type', 'text/plain').send('x'.repeat(40_000));
    expect(big.status).toBe(204);
    const pre = await request(app).options(CLIENT_ERRORS_PATH).set('Origin', 'https://learnrithm.com');
    expect(pre.status).toBe(204);
    expect(allowedOrigin('http://localhost:3000', true)).toBe(false);
    expect(allowedOrigin('http://localhost:3000', false)).toBe(true);
  });
});
