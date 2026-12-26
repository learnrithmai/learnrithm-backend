/**
 * DEPENDENCY WATCH: outbound failures to AI providers, email, push, payments,
 * and the database. HTTP calls are observed globally through Node's
 * diagnostics_channel (covers axios/node-fetch via `http` and global fetch via
 * undici), so no call site has to change. Non-HTTP failures (SMTP, Prisma,
 * AI fallbacks) report through recordDependency().
 */
import diagnosticsChannel from 'node:diagnostics_channel';
import { escapeHtml } from '@/services/telegramBot';
import { sanitizeMessage } from './alertCore';
import { sendAlert } from './alerts';
import { buildRecord, type DependencyHit } from './incidents';
import { captureRecord, deploySha, requestContext, type RequestCtx } from './context';

const WINDOW_MS = 5 * 60_000;
const MIN_FAILURES = 5;
const RATE_THRESHOLD = 0.3;
const CONSECUTIVE_THRESHOLD = 3;
const REALERT_MS = 15 * 60_000;

interface DepState {
  events: Array<{ t: number; ok: boolean }>;
  consecutive: number;
  lastError?: string;
  alertedAt?: number;
  down: boolean;
}

const deps = new Map<string, DepState>();

const HOSTS: Array<[RegExp, string]> = [
  [/(^|\.)openai\.com$/, 'OpenAI'],
  [/(^|\.)deepseek\.com$/, 'DeepSeek'],
  [/generativelanguage\.googleapis\.com$/, 'Gemini'],
  [/(^|\.)(bigmodel\.cn|z\.ai)$/, 'GLM'],
  [/(^|\.)zeptomail\.(com|eu|in)$/, 'ZeptoMail'],
  [/(^|\.)onesignal\.com$/, 'OneSignal'],
  [/(^|\.)revenuecat\.com$/, 'RevenueCat'],
  [/(^|\.)polar\.sh$/, 'Polar'],
  [/(^|\.)paystack\.co$/, 'Paystack'],
  [/(^|\.)cartesia\.ai$/, 'Cartesia'],
];

export function dependencyForHost(host: string): string | undefined {
  const h = host.toLowerCase().replace(/:\d+$/, '');
  for (const [re, name] of HOSTS) if (re.test(h)) return name;
  try {
    const base = process.env.OPENAI_BASE_URL;
    if (base && new URL(base).hostname.toLowerCase() === h) return 'AI gateway';
  } catch {
    /* ignore */
  }
  return undefined;
}

function state(name: string): DepState {
  let s = deps.get(name);
  if (!s) {
    s = { events: [], consecutive: 0, down: false };
    deps.set(name, s);
  }
  return s;
}

/** Record one outbound call result. Never throws. */
export function recordDependency(name: string, ok: boolean, error?: unknown, now = Date.now(), hit?: Omit<DependencyHit, 'name'>, ctx?: RequestCtx): void {
  try {
    if (!ok) {
      const c = ctx ?? requestContext.getStore();
      const dep: DependencyHit = { name, ...hit, error: error === undefined ? undefined : sanitizeMessage(error, 140) };
      if (c && c.deps.length < 10) c.deps.push(dep);
      captureRecord(buildRecord({ kind: 'dependency', requestId: c?.requestId, sha: deploySha(), error: error ?? 'failed', dependency: dep }));
    }
    const s = state(name);
    s.events.push({ t: now, ok });
    if (s.events.length > 2000) s.events.splice(0, s.events.length - 2000);
    s.events = s.events.filter((e) => now - e.t < WINDOW_MS);
    if (ok) {
      s.consecutive = 0;
    } else {
      s.consecutive += 1;
      if (error !== undefined) s.lastError = sanitizeMessage(error, 140);
    }
    const failures = s.events.filter((e) => !e.ok).length;
    const rate = s.events.length ? failures / s.events.length : 0;
    const spiking = (failures >= MIN_FAILURES && rate >= RATE_THRESHOLD) || s.consecutive >= CONSECUTIVE_THRESHOLD;

    if (spiking && (!s.alertedAt || now - s.alertedAt >= REALERT_MS)) {
      s.alertedAt = now;
      s.down = true;
      sendAlert(
        `🟠 <b>${escapeHtml(name)} is failing</b>\n${failures}/${s.events.length} calls failed in 5 min` +
          (s.consecutive >= CONSECUTIVE_THRESHOLD ? ` (${s.consecutive} in a row)` : '') +
          (s.lastError ? `\nLast error: ${escapeHtml(s.lastError)}` : ''),
      );
    } else if (s.down && ok && rate < 0.1 && s.events.filter((e) => e.ok).length >= 3) {
      s.down = false;
      s.alertedAt = undefined;
      sendAlert(`🟢 <b>${escapeHtml(name)} recovered</b>`, 'recovery');
    }
  } catch {
    /* never throw */
  }
}

/** Immediate alert when a code path falls back (e.g. AI → deterministic). Deduped by recordDependency. */
export function recordFallback(name: string, reason: unknown): void {
  recordDependency(name, false, `fallback: ${sanitizeMessage(reason, 100)}`);
}

export function dependencySummary(now = Date.now()): Array<{ name: string; down: boolean; failures: number; calls: number }> {
  return [...deps.entries()].map(([name, s]) => {
    const recent = s.events.filter((e) => now - e.t < WINDOW_MS);
    return { name, down: s.down, failures: recent.filter((e) => !e.ok).length, calls: recent.length };
  });
}

/** Prisma errors that mean "the database is unhealthy", not "your query was wrong". */
export function isInfraDbError(err: unknown): boolean {
  const e = err as { name?: string; code?: string } | null;
  if (!e) return false;
  if (/Initialization|RustPanic|UnknownRequest/.test(e.name ?? '')) return true;
  return typeof e.code === 'string' && (/^P1/.test(e.code) || e.code === 'P2024' || e.code === 'P2034');
}

let installed = false;
interface Pending { dep: string; host: string; start: number; ctx?: RequestCtx }
const reqDep = new WeakMap<object, Pending>();

/** Subscribe to Node's HTTP + undici diagnostics channels once. */
export function installDependencyWatch(): void {
  if (installed) return;
  installed = true;
  try {
    const sub = (name: string, fn: (msg: any) => void) => {
      try {
        diagnosticsChannel.subscribe(name, (msg) => {
          try {
            fn(msg);
          } catch {
            /* never throw */
          }
        });
      } catch {
        /* channel not available on this Node version */
      }
    };

    // node:http (axios, node-fetch → openai v4 SDK, etc.)
    sub('http.client.request.start', ({ request }) => {
      const host = request?.host ?? request?.getHeader?.('host');
      const dep = host ? dependencyForHost(String(host)) : undefined;
      if (dep) reqDep.set(request, { dep, host: String(host), start: Date.now(), ctx: requestContext.getStore() });
    });
    sub('http.client.response.finish', ({ request, response }) => {
      const p = reqDep.get(request);
      if (!p) return;
      const code = Number(response?.statusCode ?? 0);
      recordDependency(p.dep, !(code >= 500 || code === 429), code ? `HTTP ${code}` : undefined, Date.now(), { host: p.host, status: code, latencyMs: Date.now() - p.start }, p.ctx);
    });
    sub('http.client.request.error', ({ request, error }) => {
      const p = reqDep.get(request);
      if (p) recordDependency(p.dep, false, error, Date.now(), { host: p.host, latencyMs: Date.now() - p.start }, p.ctx);
    });

    // undici (global fetch)
    sub('undici:request:create', ({ request }) => {
      const origin = String(request?.origin ?? '');
      let host = '';
      try {
        host = new URL(origin).hostname;
      } catch {
        host = origin;
      }
      const dep = dependencyForHost(host);
      if (dep) reqDep.set(request, { dep, host, start: Date.now(), ctx: requestContext.getStore() });
    });
    sub('undici:request:headers', ({ request, response }) => {
      const p = reqDep.get(request);
      if (!p) return;
      const code = Number(response?.statusCode ?? 0);
      recordDependency(p.dep, !(code >= 500 || code === 429), `HTTP ${code}`, Date.now(), { host: p.host, status: code, latencyMs: Date.now() - p.start }, p.ctx);
    });
    sub('undici:request:error', ({ request, error }) => {
      const p = reqDep.get(request);
      if (p) recordDependency(p.dep, false, error, Date.now(), { host: p.host, latencyMs: Date.now() - p.start }, p.ctx);
    });
  } catch {
    /* never throw */
  }
}

export function __resetDependencyWatch(): void {
  deps.clear();
}
