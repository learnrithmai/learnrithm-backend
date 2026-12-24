/**
 * WEB APP (browser) error ingest. The Next.js web app batches uncaught
 * errors / unhandled rejections / error-boundary catches and beacons them to
 * POST /api/v2/monitor/client-errors (routes/api/v2/clientErrors.ts).
 *
 * Every event becomes an ErrorRecord of kind 'browser' in the shared
 * IncidentStore (so it shows in /internal/monitor/incidents and is synced to
 * the MonitorState DO like any other incident), and alerts on Telegram as
 * "🌐 Web browser error" — one per fingerprint per 15 min, plus a spike alert.
 *
 * Nothing the client sends is trusted: strict schema, every string sanitized
 * (emails / tokens / ids stripped), stack frames reduced to file:line:col,
 * breadcrumbs reduced to short labels. Never throws.
 */
import { z } from 'zod';
import { escapeHtml } from '@/services/telegramBot';
import { Deduper, RateLimiter, normalizePath, sanitizeMessage } from './alertCore';
import { sendAlert } from './alerts';
import { reproSummary, type BrowserInfo, type ErrorRecord } from './incidents';
import { captureRecord, deploySha } from './context';

export const MAX_EVENTS_PER_BATCH = 10;
export const MAX_BODY_BYTES = 16 * 1024;
export const PER_IP_PER_MIN = 30;
export const GLOBAL_PER_MIN = 600;
export const SPIKE_THRESHOLD = 50; // browser events in 5 min
const MAX_FRAMES = 10;

const str = (max: number) => z.string().max(max);

const eventSchema = z
  .object({
    source: z.enum(['error', 'unhandledrejection', 'boundary', 'test']),
    name: str(100).optional(),
    message: str(2000),
    stack: str(8000).optional(),
    route: str(500),
    count: z.number().int().min(1).max(10_000).optional(),
    ts: z.number().optional(),
    breadcrumbs: z.array(str(200)).max(10).optional(),
  })
  .strict();

export const batchSchema = z
  .object({
    v: z.literal(1),
    build: str(80).optional(),
    userId: str(80).optional(),
    sessionId: str(80).optional(),
    viewportWidth: z.number().int().min(0).max(20_000).optional(),
    online: z.boolean().optional(),
    unloading: z.boolean().optional(),
    events: z.array(eventSchema).min(1).max(MAX_EVENTS_PER_BATCH),
  })
  .strict();

export type ClientBatch = z.infer<typeof batchSchema>;
export type ClientEvent = z.infer<typeof eventSchema>;

// ---------------------------------------------------------------- sanitizing

/** Strings from the browser: the shared sanitizer plus long opaque ids / JWTs / urls' query strings. */
export function cleanText(s: unknown, max = 200): string {
  const raw = String(s ?? '')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '<jwt>')
    .replace(/(https?:\/\/[^\s?#"']+)[?#][^\s"']*/g, '$1')
    .replace(/\?[^\s"'?]*=[^\s"']*/g, '')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '<token>')
    .replace(/\b\d{6,}\b/g, ':n');
  return sanitizeMessage(raw, max);
}

const FRAME_RE = /((?:https?|webpack(?:-internal)?|chrome-extension|moz-extension|safari-(?:web-)?extension|blob|file|app):\/\/\/?[^\s()@]+?):(\d+):(\d+)/;
export const EXTENSION_RE = /(chrome|moz|safari(-web)?|ms-browser)-extension:\/\//i;

export interface Frame { file: string; line: number; col: number; inApp: boolean }

function isAppHost(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1' || host === 'learnrithm.com' || host.endsWith('.learnrithm.com');
}

/** Parse Chrome ("at fn (url:l:c)") and Firefox/Safari ("fn@url:l:c") stacks into frames. */
export function parseFrames(stack: string | undefined, max = MAX_FRAMES): Frame[] {
  if (!stack) return [];
  const out: Frame[] = [];
  for (const line of stack.split('\n')) {
    const m = FRAME_RE.exec(line);
    if (!m) continue;
    let file = m[1].replace(/[?#].*$/, '');
    let inApp = false;
    try {
      const u = new URL(file);
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        inApp = isAppHost(u.hostname);
        file = inApp ? u.pathname : `${u.hostname}${u.pathname}`;
      } else if (u.protocol.startsWith('webpack')) {
        inApp = !file.includes('node_modules');
      }
    } catch {
      /* keep raw */
    }
    file = file.replace(/\/[0-9a-f]{24}(?=\/|$)/gi, '/:id').slice(0, 160);
    out.push({ file, line: Number(m[2]), col: Number(m[3]), inApp });
    if (out.length >= max) break;
  }
  return out;
}

/** Top in-app frame, chunk hash stripped, column dropped: stable across most rebuilds of unchanged code. */
export function topFrameKey(frames: Frame[]): string {
  const f = frames.find((x) => x.inApp) ?? frames[0];
  if (!f) return '-';
  return `${f.file.replace(/[-.][0-9a-f]{8,}(?=\.js)/gi, '').replace(/\/[0-9a-f]{16,}\//gi, '/:hash/')}:${f.line}`;
}

/** Page route pattern: ids collapsed, query/hash dropped. Accepts a path or full URL. */
export function pageRoute(route: string): string {
  let p = route;
  try {
    if (/^https?:\/\//.test(p)) p = new URL(p).pathname;
  } catch {
    /* keep */
  }
  p = p.split(/[?#]/)[0] || '/';
  return normalizePath(p).replace(/\/[^/]*@[^/]*/g, '/:email').slice(0, 120);
}

export function parseUa(ua: string | undefined): { browser?: string; os?: string } {
  if (!ua) return {};
  const browser = /Edg\//.test(ua) ? 'Edge'
    : /OPR\/|Opera/.test(ua) ? 'Opera'
    : /SamsungBrowser/.test(ua) ? 'Samsung'
    : /FBAN|FBAV|Instagram|TikTok/.test(ua) ? 'In-app'
    : /CriOS|Chrome\//.test(ua) ? 'Chrome'
    : /FxiOS|Firefox\//.test(ua) ? 'Firefox'
    : /Safari\//.test(ua) ? 'Safari'
    : 'Other';
  const os = /Windows/.test(ua) ? 'Windows'
    : /iPhone|iPad|iPod/.test(ua) ? 'iOS'
    : /Android/.test(ua) ? 'Android'
    : /CrOS/.test(ua) ? 'ChromeOS'
    : /Mac OS X|Macintosh/.test(ua) ? 'macOS'
    : /Linux/.test(ua) ? 'Linux'
    : 'Other';
  return { browser, os };
}

export function viewportClass(w: number | undefined): BrowserInfo['viewport'] {
  if (!w) return undefined;
  return w < 640 ? 'mobile' : w < 1024 ? 'tablet' : 'desktop';
}

const BOT_RE = /bot\b|bot\/|crawler|spider|crawling|headless|lighthouse|pagespeed|slurp|facebookexternalhit|preview|phantomjs|puppeteer|playwright|selenium/i;
const ABORT_RE = /abort(ed)?\b|AbortError|request was cancel+ed|^cancel+ed$/i;
const NETWORK_RE = /^(TypeError: )?(Failed to fetch|Load failed|NetworkError when attempting to fetch resource\.?|Network request failed|ChunkLoadError.*)$/i;

/** Returns a reason when the event is noise we never record, else null. */
export function noiseReason(e: ClientEvent, batch: Pick<ClientBatch, 'online' | 'unloading'>, ua: string | undefined): string | null {
  if (ua && BOT_RE.test(ua)) return 'bot';
  if (!ua) return 'no-ua';
  const msg = e.message.trim();
  if (EXTENSION_RE.test(e.stack ?? '') || EXTENSION_RE.test(msg)) return 'extension';
  if (/ResizeObserver loop/i.test(msg)) return 'resize-observer';
  if (/^Script error\.?$/i.test(msg) && !parseFrames(e.stack).length) return 'script-error';
  if (e.name === 'AbortError' || ABORT_RE.test(msg)) return 'abort';
  if (NETWORK_RE.test(msg) && (batch.unloading || batch.online === false)) return 'network-on-navigation';
  return null;
}

/** One sanitized record. Never contains a raw string from the client. */
export function buildBrowserRecord(e: ClientEvent, batch: ClientBatch, ua: string | undefined, now = Date.now()): ErrorRecord {
  const frames = parseFrames(e.stack);
  const name = e.name ? cleanText(e.name, 60) : undefined;
  const { browser, os } = parseUa(ua);
  const userId = batch.userId && /^[A-Za-z0-9_-]{1,40}$/.test(batch.userId) && !/@/.test(batch.userId) ? batch.userId : undefined;
  return {
    kind: 'browser',
    at: new Date(now).toISOString(),
    sha: deploySha(),
    route: pageRoute(e.route),
    userId,
    error: {
      name: name && name !== 'Error' ? name : undefined,
      message: cleanText(e.message, 200) || '(empty message)',
      stack: frames.length ? frames.map((f) => `${f.file}:${f.line}:${f.col}`) : undefined,
    },
    browser: {
      source: e.source,
      browser,
      os,
      build: batch.build ? cleanText(batch.build, 40) : undefined,
      viewport: viewportClass(batch.viewportWidth),
      online: batch.online,
      breadcrumbs: e.breadcrumbs?.slice(-5).map((b) => cleanText(b, 60)).filter(Boolean),
      clientCount: e.count && e.count > 1 ? e.count : undefined,
      topFrame: topFrameKey(frames),
    },
  };
}

// ---------------------------------------------------------------- limits + alerts

const ipLimiters = new Map<string, RateLimiter>();
let globalLimiter = new RateLimiter(GLOBAL_PER_MIN, 60_000);
const alertDeduper = new Deduper(15 * 60_000);
/** Browser alerts get their own budget so web noise can't use up the shared 30/hour Telegram cap. */
export const BROWSER_ALERTS_PER_HOUR = 10;
let browserAlertBudget = new RateLimiter(BROWSER_ALERTS_PER_HOUR, 60 * 60_000);
const spikeDeduper = new Deduper(60 * 60_000);
const affected = new Map<string, Set<string>>();
const fpRecord = new Map<string, ErrorRecord>();
let spikeWindow = { start: 0, count: 0, byFp: new Map<string, number>() };

function allowIp(ip: string, now: number): boolean {
  let l = ipLimiters.get(ip);
  if (!l) {
    if (ipLimiters.size > 5000) ipLimiters.clear();
    l = new RateLimiter(PER_IP_PER_MIN, 60_000);
    ipLimiters.set(ip, l);
  }
  return l.allow(now);
}

function alertText(r: ErrorRecord, incId: string | undefined, n: number, users: number, still = false): string {
  const title = `${r.error?.name ? `${r.error.name}: ` : ''}${r.error?.message ?? ''}`;
  return (
    `🌐 <b>Web browser error</b>${still ? ' (still happening)' : ''}\n<code>${escapeHtml(r.route ?? '/')}</code>\n${escapeHtml(title)}` +
    `\n${n}× in the last 15 min · ${users} user${users === 1 ? '' : 's'} affected` +
    `\n<code>${escapeHtml(reproSummary(r))}</code>` +
    (incId ? `\nIncident: <code>${incId}</code>` : '')
  );
}

export interface IngestResult { accepted: number; dropped: Record<string, number> }

/** Validate + record + alert. Never throws; callers always answer 204. */
export function ingestBrowserBatch(raw: unknown, meta: { ip: string; ua?: string }, now = Date.now()): IngestResult {
  const result: IngestResult = { accepted: 0, dropped: {} };
  const drop = (why: string, n = 1) => { result.dropped[why] = (result.dropped[why] ?? 0) + n; };
  try {
    let body = raw;
    if (typeof raw === 'string') {
      if (raw.length > MAX_BODY_BYTES) { drop('too-large'); return result; }
      try { body = JSON.parse(raw); } catch { drop('bad-json'); return result; }
    }
    const parsed = batchSchema.safeParse(body);
    if (!parsed.success) { drop('invalid'); return result; }
    const batch = parsed.data;
    const who = batch.userId ?? batch.sessionId ?? meta.ip;

    for (const e of batch.events) {
      const noise = noiseReason(e, batch, meta.ua);
      if (noise) { drop(noise); continue; }
      if (!allowIp(meta.ip, now)) { drop('ip-rate-limit'); continue; }
      if (!globalLimiter.allow(now)) { drop('global-rate-limit'); continue; }

      const rec = buildBrowserRecord(e, batch, meta.ua, now);
      const incId = captureRecord(rec);
      result.accepted += 1;
      const fp = `${rec.browser?.topFrame}|${rec.error?.message}`;
      fpRecord.set(fp, rec);
      if (fpRecord.size > 2000) fpRecord.delete(fpRecord.keys().next().value as string);
      let users = affected.get(fp);
      if (!users) { users = new Set(); affected.set(fp, users); }
      if (users.size < 1000) users.add(String(who));

      if (now - spikeWindow.start > 5 * 60_000) spikeWindow = { start: now, count: 0, byFp: new Map() };
      spikeWindow.count += 1;
      spikeWindow.byFp.set(fp, (spikeWindow.byFp.get(fp) ?? 0) + 1);

      const n = alertDeduper.hit(fp, now);
      if (n > 0 && browserAlertBudget.allow(now)) {
        sendAlert(alertText(rec, incId, n, users.size));
        users.clear();
      }
      if (spikeWindow.count >= SPIKE_THRESHOLD && spikeDeduper.hit('spike', now) > 0) {
        const top = [...spikeWindow.byFp.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3)
          .map(([k, c]) => `• ${escapeHtml(fpRecord.get(k)?.error?.message ?? k)} (${c})`).join('\n');
        sendAlert(`🌐 <b>Web browser error spike</b>\n${spikeWindow.count} browser errors in under 5 min\n${top}`);
      }
    }
  } catch {
    drop('internal');
  }
  if (Object.keys(result.dropped).length) console.warn('[browser-errors] dropped', JSON.stringify(result.dropped), 'accepted', result.accepted);
  return result;
}

/** Called from the 5-min monitoring loop: report repeats that were deduped. */
export function flushBrowserAlerts(now = Date.now()): void {
  try {
    for (const { key, count } of alertDeduper.flush(now)) {
      const rec = fpRecord.get(key);
      if (!rec || !browserAlertBudget.allow(now)) continue;
      const users = affected.get(key)?.size ?? 0;
      affected.get(key)?.clear();
      sendAlert(alertText(rec, undefined, count, users, true));
    }
  } catch {
    /* never throw */
  }
}

/** Test helper. */
export function __resetBrowserErrors(): void {
  ipLimiters.clear();
  globalLimiter = new RateLimiter(GLOBAL_PER_MIN, 60_000);
  browserAlertBudget = new RateLimiter(BROWSER_ALERTS_PER_HOUR, 60 * 60_000);
  affected.clear();
  fpRecord.clear();
  spikeWindow = { start: 0, count: 0, byFp: new Map() };
  (alertDeduper as any).seen.clear();
  (spikeDeduper as any).seen.clear();
}
