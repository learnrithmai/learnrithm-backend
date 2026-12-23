import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';

const sent: Array<{ text: string }> = [];
vi.mock('@/services/telegramBot', () => ({
  sendTelegramMessage: vi.fn(async (text: string) => {
    sent.push({ text });
    return { sent: true };
  }),
  escapeHtml: (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
}));

import {
  Deduper,
  MuteState,
  RateLimiter,
  StreakCounter,
  fingerprint,
  maskEmail,
  normalizePath,
  parseDuration,
  sanitizeMessage,
  stepProbe,
  type ProbeState,
} from '../alertCore';
// Non-literal path so tsc (rootDir: src) doesn't pull Worker code into the app typecheck.
const LOGIC_PATH = '../../../../cloudflare/monitorLogic';
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let evaluateWorkerWindows: any, groupWorkerRows: any, stepAll: any;
beforeAll(async () => {
  ({ evaluateWorkerWindows, groupWorkerRows, stepAll } = await import(/* @vite-ignore */ LOGIC_PATH));
});
import { alertLimiter, muteState, sendAlertAsync } from '../alerts';
import { recordServerError, errorsLastHour, dailyErrorLine, __resetErrorWatch } from '../errorWatch';
import { recordDependency, dependencySummary, dependencyForHost, isInfraDbError, __resetDependencyWatch } from '../dependencyWatch';
import { heartbeat, checkHeartbeats, __resetHeartbeats } from '../heartbeats';

const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  sent.length = 0;
  process.env.TELEGRAM_BOT_TOKEN = 't';
  process.env.TELEGRAM_SIGNUP_CHAT_ID = '1';
  muteState.unmute();
  alertLimiter.takeSuppressed();
  (alertLimiter as any).sent = [];
  __resetErrorWatch();
  __resetDependencyWatch();
});

describe('email masking + sanitizing', () => {
  it('masks emails', () => {
    expect(maskEmail('abcdef@gmail.com')).toBe('ab***@gmail.com');
    expect(maskEmail('ab@x.io')).toBe('a***@x.io');
    expect(maskEmail('a@x.io')).toBe('a***@x.io');
    expect(maskEmail('nope')).toBeUndefined();
    expect(maskEmail(undefined)).toBeUndefined();
  });
  it('strips emails, ids and secrets from messages', () => {
    const m = sanitizeMessage('user peter@x.com id 65f1a2b3c4d5e6f7a8b9c0d1 token=abc123 sk_live_ABCDEFGHIJKL');
    expect(m).not.toContain('peter@x.com');
    expect(m).not.toContain('65f1a2b3c4d5e6f7a8b9c0d1');
    expect(m).not.toContain('abc123');
    expect(m).not.toContain('ABCDEFGHIJKL');
  });
  it('normalizes paths', () => {
    expect(normalizePath('/api/v2/course/65f1a2b3c4d5e6f7a8b9c0d1/topic/3?x=1')).toBe('/api/v2/course/:id/topic/:n');
  });
});

describe('fingerprint dedupe + rate limit', () => {
  it('groups numbers into one fingerprint', () => {
    expect(fingerprint('GET /a', 'timeout after 300ms')).toBe(fingerprint('GET /a', 'timeout after 500ms'));
  });
  it('alerts once per window then reports the count', () => {
    const d = new Deduper(15 * 60_000);
    expect(d.hit('k', 0)).toBe(1);
    for (let i = 1; i <= 11; i++) expect(d.hit('k', i * 1000)).toBe(0);
    expect(d.hit('k', 15 * 60_000)).toBe(12);
  });
  it('flush reports pending repeats after the window', () => {
    const d = new Deduper(1000);
    d.hit('k', 0);
    d.hit('k', 10);
    d.hit('k', 20);
    expect(d.flush(500)).toEqual([]);
    expect(d.flush(1500)).toEqual([{ key: 'k', count: 2, sinceMs: 1490 }]);
  });
  it('caps messages per hour and counts suppressed', () => {
    const r = new RateLimiter(3, 60_000);
    expect([r.allow(0), r.allow(1), r.allow(2), r.allow(3), r.allow(4)]).toEqual([true, true, true, false, false]);
    expect(r.takeSuppressed()).toBe(2);
    expect(r.allow(60_001)).toBe(true);
  });
  it('recordServerError sends one alert for 12 identical errors, with masked email', async () => {
    for (let i = 0; i < 12; i++) {
      recordServerError({ method: 'POST', route: '/api/v2/quiz', status: 500, message: 'boom', email: 'peter@x.com' }, 1000 + i);
    }
    await flush();
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain('POST /api/v2/quiz');
    expect(sent[0].text).toContain('pe***@x.com');
    expect(sent[0].text).not.toContain('peter@x.com');
    expect(errorsLastHour(2000).total).toBe(12);
    expect(dailyErrorLine(2000)).toContain('12 server errors');
  });
  it('appends the suppressed count once the cap frees up', async () => {
    (alertLimiter as any).maxPerWindow = 1;
    await sendAlertAsync('a');
    expect(await sendAlertAsync('b')).toBe(false);
    (alertLimiter as any).sent = [];
    await sendAlertAsync('c');
    expect(sent.at(-1)!.text).toContain('1 alerts suppressed');
    (alertLimiter as any).maxPerWindow = 30;
  });
});

describe('consecutive failures + recovery', () => {
  it('alerts after 2 failures and recovers once', () => {
    let s: ProbeState = { consecutiveFailures: 0 };
    let r = stepProbe(s, false, 'HTTP 502', 0);
    expect(r.transition.type).toBe('none');
    r = stepProbe(r.state, false, 'HTTP 502', 60_000);
    expect(r.transition).toEqual({ type: 'down', failures: 2, detail: 'HTTP 502' });
    r = stepProbe(r.state, false, 'HTTP 502', 120_000);
    expect(r.transition.type).toBe('none'); // no repeat
    r = stepProbe(r.state, true, '200', 7 * 60_000);
    expect(r.transition).toEqual({ type: 'recovered', downMinutes: 7 });
    r = stepProbe(r.state, true, '200', 8 * 60_000);
    expect(r.transition.type).toBe('none');
    s = r.state;
    expect(s.consecutiveFailures).toBe(0);
  });
  it('a single blip does not alert', () => {
    const a = stepAll({}, [{ name: 'x', ok: false, detail: 'e' }], 0);
    const b = stepAll(a.states, [{ name: 'x', ok: true, detail: '200' }], 1);
    expect([...a.down, ...b.down, ...b.recovered]).toEqual([]);
  });
  it('same-route streak counter resets on success', () => {
    const c = new StreakCounter();
    expect([c.record('r', true), c.record('r', true), c.record('r', false), c.record('r', true)]).toEqual([1, 2, 0, 1]);
  });
});

describe('cloudflare workers windows', () => {
  it('groups rows per script with top status', () => {
    const g = groupWorkerRows([
      { script: 'a', status: 'success', requests: 100, errors: 0 },
      { script: 'a', status: 'scriptThrewException', requests: 3, errors: 3 },
      { script: 'a', status: 'exceededResources', requests: 1, errors: 1 },
    ]);
    expect(g).toEqual([{ script: 'a', requests: 104, errors: 4, topStatus: 'scriptThrewException' }]);
  });
  it('alerts on 2 consecutive error windows or a spike, then recovers', () => {
    let ev = evaluateWorkerWindows([{ script: 'a', requests: 10, errors: 1 }], {});
    expect(ev.alerts).toEqual([]);
    ev = evaluateWorkerWindows([{ script: 'a', requests: 10, errors: 1 }], ev.streaks);
    expect(ev.alerts.map((a: { script: string }) => a.script)).toEqual(['a']);
    ev = evaluateWorkerWindows([{ script: 'a', requests: 10, errors: 0 }], ev.streaks);
    expect(ev.recovered).toEqual(['a']);
    ev = evaluateWorkerWindows([{ script: 'b', requests: 50, errors: 25 }], {});
    expect(ev.alerts.map((a: { script: string }) => a.script)).toEqual(['b']);
  });
});

describe('mute', () => {
  it('parses durations', () => {
    expect(parseDuration('30m')).toBe(30 * 60_000);
    expect(parseDuration('2h')).toBe(2 * 3_600_000);
    expect(parseDuration('45')).toBe(45 * 60_000);
    expect(parseDuration(undefined)).toBe(3_600_000);
    expect(parseDuration('soon')).toBeNull();
  });
  it('mutes alerts but never recoveries', () => {
    const m = new MuteState();
    m.mute(60_000, 0);
    expect(m.shouldSend('alert', 10)).toBe(false);
    expect(m.shouldSend('recovery', 10)).toBe(true);
    m.unmute();
    expect(m.shouldSend('alert', 20)).toBe(true);
  });
  it('sendAlert respects mute; recovery still goes after unmute', async () => {
    muteState.mute(60_000, Date.now());
    expect(await sendAlertAsync('down', 'alert')).toBe(false);
    muteState.unmute();
    expect(await sendAlertAsync('recovered', 'recovery')).toBe(true);
    expect(sent.map((s) => s.text)).toEqual(['recovered']);
  });
});

describe('dependency watch + heartbeats', () => {
  it('maps hosts', () => {
    expect(dependencyForHost('api.openai.com')).toBe('OpenAI');
    expect(dependencyForHost('api.paystack.co:443')).toBe('Paystack');
    expect(dependencyForHost('example.com')).toBeUndefined();
  });
  it('alerts on 3 failures in a row, then recovers', async () => {
    for (let i = 0; i < 3; i++) recordDependency('OpenAI', false, 'HTTP 503', 1000 + i);
    await flush();
    expect(sent.filter((s) => s.text.includes('OpenAI is failing'))).toHaveLength(1);
    for (let i = 0; i < 30; i++) recordDependency('OpenAI', true, undefined, 2000 + i);
    await flush();
    expect(sent.some((s) => s.text.includes('OpenAI recovered'))).toBe(true);
    expect(dependencySummary(3000)[0].down).toBe(false);
  });
  it('classifies infra db errors', () => {
    expect(isInfraDbError({ code: 'P1001' })).toBe(true);
    expect(isInfraDbError({ code: 'P2002' })).toBe(false);
  });
  it('flags a missed job once', async () => {
    __resetHeartbeats(0);
    heartbeat('streak-sweep', true, undefined, 0);
    checkHeartbeats(36 * 60_000);
    checkHeartbeats(40 * 60_000);
    await flush();
    expect(sent.filter((s) => s.text.includes('streak-sweep') && s.text.includes('missed'))).toHaveLength(1);
  });
});
