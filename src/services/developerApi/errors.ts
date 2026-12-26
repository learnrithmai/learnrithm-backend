/**
 * The error log a developer reads while integrating: every request of theirs
 * that the API refused (a bad field, an unknown id, no credits, too many
 * requests…), with the same code and message their code received and a
 * request id to quote to support.
 *
 * Model calls that fail are already in the request log (`devapi_logs`, status
 * "error"); this covers the requests that never reached the model. A request
 * with a missing or wrong key belongs to no account, so it cannot be shown to
 * anyone and is not kept.
 *
 * What is stored is what we told the caller, never what they sent: no request
 * body, no query string, no headers. Writing never slows or breaks a request,
 * and a flood of bad requests cannot fill the database: each account keeps at
 * most MAX_PER_MINUTE entries a minute (the rest are counted, not stored).
 */
import type { Request } from 'express';
import logger from '@/utils/chalkLogger';
import { LOG_RETENTION_MS, devStore, newId } from './store';

export interface ApiErrorEntry {
  _id: string;
  partnerId: string;
  at: number;
  method: string;
  /** The route that answered, with ids left as placeholders (":courseId") when Express knows it. */
  path: string;
  status: number;
  code: string;
  message: string;
  /** The student the request was about, when the request named one. */
  endUserId: string | null;
  keyId: string | null;
  via: 'key' | 'session';
}

const MAX_PER_MINUTE = 60;
const windows = new Map<string, { minute: number; count: number; dropped: number }>();

export const newRequestId = (): string => newId('req');

function studentOf(req: Request): string | null {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const user = body.user as unknown;
  const candidates = [typeof user === 'string' ? user : (user as { id?: unknown } | null)?.id, body.user_id, req.params?.userId, req.query?.user_id, req.query?.user];
  const id = candidates.find((c) => typeof c === 'string' && c.length > 0) as string | undefined;
  return id ? id.slice(0, 120) : null;
}

/** "/v1/courses/:courseId": the shape of the address, without the ids in it. */
function routeOf(req: Request): string {
  const actual = (req.originalUrl ?? req.url ?? '').split('?')[0].replace(/^\/developers/, '').split('/');
  const route = (req.route as { path?: unknown } | undefined)?.path;
  // The matched route covers the last part of the address: swap those parts for the route's own, placeholders and all.
  const pattern = typeof route === 'string' ? route.split('/').filter(Boolean) : [];
  if (pattern.length && pattern.length < actual.length) actual.splice(actual.length - pattern.length, pattern.length, ...pattern);
  return actual.join('/').slice(0, 160) || '/';
}

/** Records one refused request for the account that made it. Never throws, never awaited by the response. */
export function recordApiError(req: Request, requestId: string, error: { status: number; code: string; message: string }): void {
  const auth = req.devAuth;
  if (!auth) return;
  try {
    const now = Date.now();
    const minute = Math.floor(now / 60_000);
    const w = windows.get(auth.partner._id);
    const current = w && w.minute === minute ? w : { minute, count: 0, dropped: 0 };
    windows.set(auth.partner._id, current);
    if (current.count >= MAX_PER_MINUTE) {
      current.dropped += 1;
      return;
    }
    current.count += 1;
    if (windows.size > 5000) for (const [id, v] of windows) if (v.minute !== minute) windows.delete(id);
    const entry: ApiErrorEntry = {
      _id: requestId,
      partnerId: auth.partner._id,
      at: now,
      method: req.method,
      path: routeOf(req),
      status: error.status,
      code: error.code.slice(0, 60),
      message: error.message.slice(0, 400),
      endUserId: studentOf(req),
      keyId: auth.keyId ?? null,
      via: auth.via,
    };
    const { errors } = devStore().colls;
    void errors
      .insert(entry as unknown as Parameters<typeof errors.insert>[0])
      .then(() => {
        // Old entries are cleared now and then, on the back of a write.
        if (current.count === 1) return errors.deleteMany({ partnerId: auth.partner._id, at: { $lt: now - LOG_RETENTION_MS } });
        return undefined;
      })
      .catch((e) => logger.error('DeveloperApi', `error log not written: ${e instanceof Error ? e.message : String(e)}`));
  } catch (e) {
    logger.error('DeveloperApi', `error log not written: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export function errorView(e: ApiErrorEntry) {
  return { id: e._id, at: new Date(e.at).toISOString(), method: e.method, path: e.path, status: e.status, code: e.code, message: e.message, user_id: e.endUserId, source: e.via === 'session' ? 'widget' : 'api' };
}

/** The latest refused requests of an account, newest first, with a count per code for the same period. */
export async function listApiErrors(partnerId: string, options: { limit: number; before?: number; code?: string; days: number }) {
  const { errors } = devStore().colls;
  const since = Date.now() - options.days * 24 * 3_600_000;
  const filter: Record<string, unknown> = { partnerId, at: { $gte: since, ...(options.before ? { $lt: options.before } : {}) }, ...(options.code ? { code: options.code } : {}) };
  const rows = (await errors.find(filter, { sort: { at: -1 }, limit: options.limit })) as unknown as ApiErrorEntry[];
  // The summary reads the most recent 500 of the period: enough to see what is going wrong without a slow count.
  const recent = (await errors.find({ partnerId, at: { $gte: since } }, { sort: { at: -1 }, limit: 500 })) as unknown as ApiErrorEntry[];
  const byCode = new Map<string, { code: string; status: number; count: number; last_at: string; message: string }>();
  for (const e of recent) {
    const row = byCode.get(e.code);
    if (row) row.count += 1;
    else byCode.set(e.code, { code: e.code, status: e.status, count: 1, last_at: new Date(e.at).toISOString(), message: e.message });
  }
  return {
    days: options.days,
    errors: rows.map(errorView),
    by_code: [...byCode.values()].sort((a, b) => b.count - a.count),
    summary_capped: recent.length === 500,
    next_before: rows.length === options.limit ? new Date(rows[rows.length - 1].at).toISOString() : null,
  };
}

/** Test hook. */
export function resetApiErrorLimits(): void {
  windows.clear();
}
