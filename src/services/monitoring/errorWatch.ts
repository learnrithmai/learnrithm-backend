/**
 * INSIDE WATCHER: every 5xx from every endpoint, payment-webhook rejections,
 * "errors in a row" on one route, and slow endpoints. State is in-process
 * (the backend runs as a single container instance — wrangler.jsonc
 * max_instances 1), so no shared store is needed.
 *
 * Everything here is wrapped in try/catch: alerting can never break a request.
 */
import type { Request, Response, NextFunction } from 'express';
import { escapeHtml } from '@/services/telegramBot';
import {
  Deduper,
  StreakCounter,
  fingerprint,
  maskEmail,
  normalizePath,
  p95,
  sanitizeMessage,
} from './alertCore';
import { sendAlert } from './alerts';
import { buildRecord, reproSummary, type ErrorRecord } from './incidents';
import { captureRecord, deploySha, newRequestId, requestContext } from './context';

export const PROBE_HEADER = 'x-learnrithm-monitor-probe';
export const STREAK_THRESHOLD = 5;
export const SLOW_P95_MS = 8_000;
const SLOW_MIN_SAMPLES = 10;

const errorDeduper = new Deduper(15 * 60_000);
const webhookDeduper = new Deduper(10 * 60_000);
const slowDeduper = new Deduper(60 * 60_000);
const streaks = new StreakCounter();

interface FpInfo { route: string; status: number; message: string; email?: string }
const fpInfo = new Map<string, FpInfo>();

/** Per-minute buckets for /status (last hour) and per-day totals for the digest. */
const minuteBuckets = new Map<number, Map<string, number>>();
let dayTotals = { day: '', total: 0, byFp: new Map<string, number>() };
let prevDay: { day: string; total: number; top: Array<[string, number]> } | null = null;
const durations = new Map<string, number[]>();

/**
 * Route pattern from the URL with ids collapsed. (req.route is unreliable once
 * an error has bubbled out of a nested router to the global handler.)
 */
export function routePattern(req: Request): string {
  try {
    return normalizePath(req.originalUrl || req.url || '/');
  } catch {
    return '/';
  }
}

function dayKey(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

function countError(fp: string, now: number): void {
  const minute = Math.floor(now / 60_000);
  let b = minuteBuckets.get(minute);
  if (!b) {
    b = new Map();
    minuteBuckets.set(minute, b);
    for (const k of minuteBuckets.keys()) if (k < minute - 60) minuteBuckets.delete(k);
  }
  b.set(fp, (b.get(fp) ?? 0) + 1);

  const d = dayKey(now);
  if (dayTotals.day !== d) {
    if (dayTotals.day) prevDay = { day: dayTotals.day, total: dayTotals.total, top: topOf(dayTotals.byFp, 3) };
    dayTotals = { day: d, total: 0, byFp: new Map() };
  }
  dayTotals.total += 1;
  dayTotals.byFp.set(fp, (dayTotals.byFp.get(fp) ?? 0) + 1);
  if (dayTotals.byFp.size > 5000) dayTotals.byFp.delete(dayTotals.byFp.keys().next().value as string);
}

function topOf(m: Map<string, number>, n: number): Array<[string, number]> {
  return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);
}

function label(fp: string): string {
  const info = fpInfo.get(fp);
  return info ? `${info.route} — ${info.message}` : fp;
}

/** Report one failed request. Exported for tests; the middleware calls it. */
export function recordServerError(
  input: { method: string; route: string; status: number; message: string; email?: string; record?: ErrorRecord },
  now = Date.now(),
): void {
  try {
    const route = `${input.method.toUpperCase()} ${input.route}`;
    const message = sanitizeMessage(input.message || `HTTP ${input.status}`);
    const fp = fingerprint(route, message);
    const email = maskEmail(input.email);
    fpInfo.set(fp, { route, status: input.status, message, email });
    if (fpInfo.size > 3000) fpInfo.delete(fpInfo.keys().next().value as string);
    countError(fp, now);

    const incId = input.record ? captureRecord(input.record) : undefined;

    const n = errorDeduper.hit(fp, now);
    if (n > 0) {
      const countLine = n > 1 ? `\n${n}× in the last 15 min` : '';
      sendAlert(
        `🔴 <b>Server error ${input.status}</b>\n<code>${escapeHtml(route)}</code>\n${escapeHtml(message)}${countLine}` +
          (email ? `\nUser: ${escapeHtml(email)}` : '') +
          (input.record ? `\n<code>${escapeHtml(reproSummary(input.record))}</code>` : '') +
          (incId ? `\nIncident: <code>${incId}</code>` : ''),
      );
    }
  } catch {
    /* never throw */
  }
}

export function recordStreak(route: string, failed: boolean): void {
  try {
    const n = streaks.record(route, failed);
    if (n === STREAK_THRESHOLD || (n > STREAK_THRESHOLD && n % 25 === 0)) {
      sendAlert(`🚨 <b>${n} errors in a row</b> on <code>${escapeHtml(route)}</code> — every recent request failed.`);
    }
  } catch {
    /* never throw */
  }
}

export function recordWebhookRejection(route: string, status: number, now = Date.now(), record?: ErrorRecord): void {
  try {
    const incId = record ? captureRecord(record) : undefined;
    const n = webhookDeduper.hit(`${route}|${status}`, now);
    if (n > 0) {
      sendAlert(
        `⚠️ <b>Payment webhook rejected</b> (${status})\n<code>${escapeHtml(route)}</code>` +
          (record?.requestId ? `\nreq <code>${escapeHtml(record.requestId)}</code>` : '') +
          (incId ? ` · incident <code>${incId}</code>` : '') +
          (n > 1 ? `\n${n}× in the last 10 min` : '') +
          `\nCheck the webhook secret / signature config — real payments may not be recorded.`,
      );
    }
  } catch {
    /* never throw */
  }
}

function recordDuration(route: string, ms: number): void {
  let arr = durations.get(route);
  if (!arr) {
    if (durations.size > 500) return;
    arr = [];
    durations.set(route, arr);
  }
  if (arr.length < 500) arr.push(ms);
}

/** Called every 5 minutes: slow-endpoint check + flush deduped repeats. */
export function periodicErrorFlush(now = Date.now()): void {
  try {
    for (const [route, arr] of durations) {
      if (arr.length >= SLOW_MIN_SAMPLES) {
        const v = p95(arr);
        if (v > SLOW_P95_MS && slowDeduper.hit(route, now) > 0) {
          sendAlert(`🐢 <b>Slow endpoint</b> <code>${escapeHtml(route)}</code>\np95 ${(v / 1000).toFixed(1)}s over the last 5 min (${arr.length} requests)`);
        }
      }
    }
    durations.clear();
    for (const { key, count, sinceMs } of errorDeduper.flush(now)) {
      const mins = Math.max(1, Math.round(sinceMs / 60_000));
      sendAlert(`🔴 <b>Still failing</b>: <code>${escapeHtml(label(key))}</code>\n${count}× in ${mins} min`);
    }
  } catch {
    /* never throw */
  }
}

function pickHeaders(req: Request): Record<string, string | undefined> {
  return {
    'x-app-version': req.get('x-app-version'),
    'x-platform': req.get('x-platform') ?? req.get('x-client-platform'),
    'user-agent': req.get('user-agent'),
    'content-type': req.get('content-type'),
  };
}

function buildRequestRecord(req: Request, res: Response, kind: ErrorRecord['kind'], requestId: string, deps: { name: string }[]): ErrorRecord {
  const user = (req as any).user as Record<string, any> | undefined;
  const errObj = res.locals?.alertErrorObj ?? (res.locals?.errorMessage ? String(res.locals.errorMessage) : undefined);
  return buildRecord({
    kind,
    requestId,
    sha: deploySha(),
    method: req.method,
    path: req.originalUrl || req.url,
    query: req.query as Record<string, unknown>,
    body: Buffer.isBuffer(req.body) ? '<raw>' : req.body,
    headers: pickHeaders(req),
    userId: user?.id ?? user?._id?.toString?.(),
    plan: user?.plan ?? user?.subscriptionPlan ?? user?.type,
    status: res.statusCode,
    error: errObj,
    dependency: deps.length ? (deps[deps.length - 1] as any) : undefined,
  });
}

/**
 * Express middleware: assigns a request id (X-Request-Id, echoed to the
 * client), runs the rest of the chain inside a request context, and observes
 * every response once it finishes.
 */
export function responseWatcher(req: Request, res: Response, next: NextFunction): void {
  const start = Date.now();
  let requestId = '';
  const ctx = { requestId: '', deps: [] as any[] };
  try {
    requestId = newRequestId(req.get('x-request-id'));
    ctx.requestId = requestId;
    (req as any).requestId = requestId;
    res.setHeader('X-Request-Id', requestId);
  } catch {
    /* never throw */
  }
  res.on('finish', () => {
    try {
      if (req.get(PROBE_HEADER)) return;
      const status = res.statusCode;
      const route = `${req.method} ${routePattern(req)}`;
      const isStream = String(res.getHeader('content-type') ?? '').includes('event-stream');
      if (!isStream) recordDuration(route, Date.now() - start);
      if (status >= 500) {
        const record = buildRequestRecord(req, res, 'http_5xx', requestId, ctx.deps);
        console.error(`[5xx] ${requestId} ${route} ${status}`);
        recordServerError({
          method: req.method,
          route: routePattern(req),
          status,
          message: String(res.locals?.alertError ?? res.locals?.errorMessage ?? ''),
          email: (req as any).user?.email,
          record,
        });
      }
      recordStreak(route, status >= 500);
      if (/\/webhook/i.test(req.originalUrl || '') && !/telegram/i.test(req.originalUrl || '') && [400, 401, 403].includes(status)) {
        recordWebhookRejection(route, status, Date.now(), buildRequestRecord(req, res, 'webhook_rejected', requestId, ctx.deps));
      }
    } catch {
      /* never throw */
    }
  });
  requestContext.run(ctx, next);
}

export function errorsLastHour(now = Date.now()): { total: number; top: Array<[string, number]> } {
  const sinceMinute = Math.floor(now / 60_000) - 60;
  const agg = new Map<string, number>();
  let total = 0;
  for (const [minute, m] of minuteBuckets) {
    if (minute <= sinceMinute) continue;
    for (const [fp, c] of m) {
      agg.set(fp, (agg.get(fp) ?? 0) + c);
      total += c;
    }
  }
  return { total, top: topOf(agg, 5).map(([fp, c]) => [label(fp), c]) };
}

/** One line for the daily digest: today's totals so far (digest runs 23:59). */
export function dailyErrorLine(now = Date.now()): string {
  const d = dayKey(now);
  const src = dayTotals.day === d ? { total: dayTotals.total, top: topOf(dayTotals.byFp, 3) } : prevDay ?? { total: 0, top: [] };
  if (!src.total) return '🛡 Errors: none recorded ✅';
  const top = src.top.map(([fp, c]) => `${escapeHtml(label(fp))} (${c})`).join('; ');
  return `🛡 Errors: ${src.total} server errors. Top: ${top}`;
}

/** Test helper. */
export function __resetErrorWatch(): void {
  minuteBuckets.clear();
  fpInfo.clear();
  durations.clear();
  dayTotals = { day: '', total: 0, byFp: new Map() };
  prevDay = null;
}
