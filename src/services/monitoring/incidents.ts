/**
 * Repro-friendly error records and incident grouping. Pure (no Node/Express
 * imports) so the Worker's MonitorState DO can share the same store logic.
 *
 * A record never contains values from the request: only body SHAPE (keys +
 * types), query KEYS, sanitized messages and a masked/opaque user id.
 */
import { fingerprint, normalizePath, sanitizeMessage } from './alertCore';

export type Shape = string | Shape[] | { [k: string]: Shape };

export interface DependencyHit { name: string; host?: string; status?: number; latencyMs?: number; error?: string }

export interface ErrorRecord {
  kind: 'http_5xx' | 'dependency' | 'webhook_rejected' | 'job' | 'browser';
  requestId?: string;
  at: string;
  sha?: string;
  method?: string;
  route?: string;
  query?: string[];
  bodyShape?: Shape;
  headers?: { appVersion?: string; platform?: string; ua?: string; contentType?: string };
  userId?: string;
  plan?: string;
  status?: number;
  error?: { name?: string; message: string; stack?: string[] };
  dependency?: DependencyHit;
  repro?: string;
  /** Web app (browser) errors only — see browserErrors.ts. */
  browser?: BrowserInfo;
}

export interface BrowserInfo {
  source: 'error' | 'unhandledrejection' | 'boundary' | 'test';
  browser?: string;
  os?: string;
  build?: string;
  viewport?: 'mobile' | 'tablet' | 'desktop';
  online?: boolean;
  breadcrumbs?: string[];
  /** Occurrences the client folded into this one report. */
  clientCount?: number;
  /** Fingerprint frame (top in-app frame, chunk hash stripped). */
  topFrame?: string;
}

export interface Incident {
  id: string;
  fingerprint: string;
  kind: ErrorRecord['kind'];
  title: string;
  firstSeen: number;
  lastSeen: number;
  count: number;
  persistent: boolean;
  samples: ErrorRecord[];
  notes: Array<{ at: number; text: string }>;
}

export const MAX_INCIDENTS = 200;
export const MAX_SAMPLES = 5;
export const INCIDENT_TTL_MS = 7 * 86_400_000;
export const PERSISTENT_COUNT = 20;
export const OPEN_WINDOW_MS = 60 * 60_000;

/** Keys + types only, depth/size capped. Values never leave this function. */
export function shapeOf(v: unknown, depth = 0): Shape {
  if (v === null) return 'null';
  if (Array.isArray(v)) {
    if (depth >= 4) return 'array';
    return v.length ? [shapeOf(v[0], depth + 1)] : [];
  }
  if (typeof v === 'object') {
    if (depth >= 4) return 'object';
    if (typeof (v as any).length === 'number' && typeof (v as any).byteLength === 'number') return 'binary';
    const out: { [k: string]: Shape } = {};
    for (const k of Object.keys(v as object).slice(0, 40)) out[safeKey(k)] = shapeOf((v as any)[k], depth + 1);
    return out;
  }
  return typeof v;
}

function safeKey(k: string): string {
  // A key can itself be data (e.g. {"peter@x.com": true}); keep it only if it looks like an identifier.
  return /^[A-Za-z_$][\w$.-]{0,40}$/.test(k) ? k : '<key>';
}

/** Top in-app stack frames as "src/file.ts:line" (falls back to non-node_modules frames). */
export function stackFrames(stack: string | undefined, max = 8): string[] | undefined {
  if (!stack) return undefined;
  const frames: string[] = [];
  for (const line of stack.split('\n').slice(1)) {
    const m = /\(?((?:[A-Za-z]:)?[^()\s]+):(\d+):\d+\)?\s*$/.exec(line.trim());
    if (!m) continue;
    const file = m[1];
    if (file.includes('node_modules') || file.startsWith('node:') || file.startsWith('internal/')) continue;
    const i = file.lastIndexOf('/src/');
    const short = i >= 0 ? file.slice(i + 1) : file.replace(/^.*\/(dist\/)/, '$1');
    frames.push(`${short}:${m[2]}`);
    if (frames.length >= max) break;
  }
  return frames.length ? frames : undefined;
}

export function uaFamily(ua: string | undefined): string | undefined {
  if (!ua) return undefined;
  if (/okhttp/i.test(ua)) return 'android-okhttp';
  if (/CFNetwork|Darwin/i.test(ua)) return 'ios-cfnetwork';
  if (/Expo|ReactNative/i.test(ua)) return 'react-native';
  if (/Edg\//.test(ua)) return 'edge';
  if (/Chrome\//.test(ua)) return 'chrome';
  if (/Firefox\//.test(ua)) return 'firefox';
  if (/Safari\//.test(ua)) return 'safari';
  if (/curl|wget|httpie|python|axios|node/i.test(ua)) return 'script';
  return 'other';
}

export function reproCurl(method: string | undefined, route: string | undefined, bodyShape: Shape | undefined, query: string[] | undefined): string {
  const q = query?.length ? `?${query.map((k) => `${k}=<${k}>`).join('&')}` : '';
  const m = (method ?? 'GET').toUpperCase();
  let cmd = `curl -X ${m} "https://backend.learnrithm.com${route ?? '/'}${q}" -H "Authorization: Bearer <token>"`;
  if (bodyShape !== undefined && m !== 'GET') {
    const tpl = JSON.stringify(bodyShape).replace(/"(string|number|boolean|null|object|array|binary)"/g, '"<$1>"');
    cmd += ` -H "Content-Type: application/json" -d '${tpl.slice(0, 600)}'`;
  }
  return cmd;
}

export interface RecordInput {
  kind: ErrorRecord['kind'];
  requestId?: string;
  now?: number;
  sha?: string;
  method?: string;
  path?: string;
  query?: Record<string, unknown>;
  body?: unknown;
  headers?: Record<string, string | undefined>;
  userId?: string;
  plan?: string;
  status?: number;
  error?: unknown;
  dependency?: DependencyHit;
}

export function buildRecord(i: RecordInput): ErrorRecord {
  const route = i.path ? normalizePath(i.path) : undefined;
  const query = i.query ? Object.keys(i.query).slice(0, 20).map(safeKey) : undefined;
  const hasBody = i.body !== undefined && i.body !== null && !(typeof i.body === 'object' && !Array.isArray(i.body) && Object.keys(i.body as object).length === 0);
  const bodyShape = hasBody ? shapeOf(i.body) : undefined;
  const err = i.error as { name?: string; message?: string; stack?: string } | string | undefined;
  const h = i.headers ?? {};
  const rec: ErrorRecord = {
    kind: i.kind,
    requestId: i.requestId,
    at: new Date(i.now ?? Date.now()).toISOString(),
    sha: i.sha,
    method: i.method?.toUpperCase(),
    route,
    query: query?.length ? query : undefined,
    bodyShape,
    headers: {
      appVersion: clip(h['x-app-version']),
      platform: clip(h['x-platform'] ?? h['x-client-platform']),
      ua: uaFamily(h['user-agent']),
      contentType: clip(h['content-type']?.split(';')[0]),
    },
    userId: i.userId ? String(i.userId).slice(0, 40) : undefined,
    plan: clip(i.plan),
    status: i.status,
    error: err === undefined ? undefined : typeof err === 'string'
      ? { message: sanitizeMessage(err) }
      : { name: err.name && err.name !== 'Error' ? err.name : undefined, message: sanitizeMessage(err.message ?? String(err)), stack: stackFrames(err.stack) },
    dependency: i.dependency,
  };
  if (i.kind === 'http_5xx' || i.kind === 'webhook_rejected') rec.repro = reproCurl(rec.method, route, bodyShape, rec.query);
  return rec;
}

function clip(s: string | undefined): string | undefined {
  return s ? sanitizeMessage(s, 40) : undefined;
}

export function recordFingerprint(r: ErrorRecord): string {
  if (r.kind === 'dependency') return `dep|${r.dependency?.name}|${fingerprint('', r.error?.message ?? '')}`;
  if (r.kind === 'job') return `job|${r.route}`;
  if (r.kind === 'browser') return `browser|${fingerprint(r.browser?.topFrame ?? '-', `${r.error?.name ?? ''} ${r.error?.message ?? ''}`)}`;
  return `${r.kind}|${fingerprint(`${r.method} ${r.route}`, r.kind === 'webhook_rejected' ? String(r.status) : r.error?.message ?? String(r.status))}`;
}

/** Short stable id from a fingerprint (FNV-1a). */
export function incidentId(fp: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < fp.length; i++) {
    h ^= fp.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `inc_${(h >>> 0).toString(36)}`;
}

export function recordTitle(r: ErrorRecord): string {
  if (r.kind === 'dependency') return `${r.dependency?.name} failing: ${r.error?.message ?? ''}`;
  if (r.kind === 'job') return `Job ${r.route}: ${r.error?.message ?? 'failed'}`;
  if (r.kind === 'browser') return `Web ${r.route}: ${r.error?.name ? `${r.error.name}: ` : ''}${r.error?.message ?? ''}`;
  return `${r.method} ${r.route} → ${r.status}${r.error?.message ? `: ${r.error.message}` : ''}`;
}

/** One-line human summary for Telegram. */
export function reproSummary(r: ErrorRecord): string {
  if (r.kind === 'browser') {
    const b = r.browser ?? ({} as BrowserInfo);
    const parts = [[b.browser, b.os, b.viewport].filter(Boolean).join('/') || 'unknown browser'];
    if (b.build) parts.push(`build ${b.build}`);
    if (b.online === false) parts.push('offline');
    if (r.error?.stack?.[0]) parts.push(`at ${r.error.stack[0]}`);
    if (b.breadcrumbs?.length) parts.push(`trail ${b.breadcrumbs.join(' → ')}`);
    return parts.join(' · ');
  }
  const parts = [`req ${r.requestId ?? '-'}`];
  if (r.bodyShape && typeof r.bodyShape === 'object' && !Array.isArray(r.bodyShape)) parts.push(`body {${Object.keys(r.bodyShape).slice(0, 6).join(',')}}`);
  if (r.query?.length) parts.push(`query ${r.query.join(',')}`);
  if (r.headers?.platform || r.headers?.appVersion) parts.push(`${r.headers.platform ?? ''} ${r.headers.appVersion ?? ''}`.trim());
  if (r.error?.stack?.[0]) parts.push(`at ${r.error.stack[0]}`);
  if (r.dependency) parts.push(`dep ${r.dependency.name}${r.dependency.status ? ` ${r.dependency.status}` : ''}`);
  return parts.join(' · ');
}

/** Bounded incident store keyed by id. Used by the container (live) and the DO (durable copy). */
export class IncidentStore {
  incidents = new Map<string, Incident>();
  dirty = new Set<string>();

  add(r: ErrorRecord, now = Date.now()): Incident {
    const fp = recordFingerprint(r);
    const id = incidentId(fp);
    let inc = this.incidents.get(id);
    if (!inc) {
      inc = { id, fingerprint: fp, kind: r.kind, title: recordTitle(r).slice(0, 200), firstSeen: now, lastSeen: now, count: 0, persistent: false, samples: [], notes: [] };
      this.incidents.set(id, inc);
    }
    inc.count += 1;
    inc.lastSeen = now;
    inc.samples.push(r);
    if (inc.samples.length > MAX_SAMPLES) inc.samples.splice(0, inc.samples.length - MAX_SAMPLES);
    if (inc.count >= PERSISTENT_COUNT) inc.persistent = true;
    this.dirty.add(id);
    this.prune(now);
    return inc;
  }

  /** Merge an incident from another copy (e.g. hydrate after restart); keeps the larger count. */
  merge(inc: Incident): void {
    const cur = this.incidents.get(inc.id);
    if (!cur || inc.lastSeen >= cur.lastSeen || inc.count > cur.count) this.incidents.set(inc.id, inc);
  }

  note(id: string, text: string, now = Date.now()): Incident | undefined {
    const inc = this.incidents.get(id);
    if (!inc) return undefined;
    inc.notes.push({ at: now, text: text.slice(0, 1000) });
    if (inc.notes.length > 20) inc.notes.splice(0, inc.notes.length - 20);
    this.dirty.add(id);
    return inc;
  }

  prune(now = Date.now()): string[] {
    const removed: string[] = [];
    for (const [id, inc] of this.incidents) if (now - inc.lastSeen > INCIDENT_TTL_MS) { this.incidents.delete(id); removed.push(id); }
    if (this.incidents.size > MAX_INCIDENTS) {
      const sorted = [...this.incidents.values()].sort((a, b) => a.lastSeen - b.lastSeen);
      for (const inc of sorted.slice(0, this.incidents.size - MAX_INCIDENTS)) { this.incidents.delete(inc.id); removed.push(inc.id); }
    }
    for (const id of removed) this.dirty.delete(id);
    return removed;
  }

  list(status: 'open' | 'persistent' | 'all' = 'open', now = Date.now()): Incident[] {
    return [...this.incidents.values()]
      .filter((i) => status === 'all' || (status === 'persistent' ? i.persistent : now - i.lastSeen < OPEN_WINDOW_MS))
      .sort((a, b) => b.lastSeen - a.lastSeen);
  }

  takeDirty(): Incident[] {
    const out = [...this.dirty].map((id) => this.incidents.get(id)).filter((x): x is Incident => !!x);
    this.dirty.clear();
    return out;
  }
}
