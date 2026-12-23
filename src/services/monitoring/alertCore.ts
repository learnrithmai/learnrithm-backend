/**
 * Pure, dependency-free building blocks for production alerting.
 * No I/O here: everything takes `now` explicitly so it is unit-testable.
 */

/** "abcdef@gmail.com" -> "ab***@gmail.com". Never returns the full local part. */
export function maskEmail(email: string | null | undefined): string | undefined {
  if (!email || typeof email !== 'string') return undefined;
  const at = email.lastIndexOf('@');
  if (at <= 0) return undefined;
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  if (!domain) return undefined;
  return `${local.slice(0, Math.min(2, Math.max(1, local.length - 1)))}***@${domain}`;
}

/** Strip secrets/ids/emails/numbers out of an error message and cap its length. */
export function sanitizeMessage(msg: unknown, max = 160): string {
  let s = msg instanceof Error ? msg.message : String(msg ?? '');
  s = s
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '<email>')
    .replace(/\b(bearer|token|key|secret|password|authorization)[=:\s]+\S+/gi, '$1=<redacted>')
    .replace(/\b(sk|pk|rk|whsec|polar_[a-z]+)_[A-Za-z0-9_-]{8,}/g, '<redacted>')
    .replace(/\b[0-9a-f]{24}\b/gi, ':id')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, ':uuid')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** Collapse ids in a raw path so "/course/65f.../topic/3" groups with its siblings. */
export function normalizePath(path: string): string {
  return (path.split('?')[0] || '/')
    .replace(/\/[0-9a-f]{24}(?=\/|$)/gi, '/:id')
    .replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\/|$)/gi, '/:uuid')
    .replace(/\/\d+(?=\/|$)/g, '/:n')
    .replace(/\/[A-Za-z0-9_-]{20,}(?=\/|$)/g, '/:token');
}

export function fingerprint(route: string, message: string): string {
  return `${route}|${message.toLowerCase().replace(/\d+/g, '#').slice(0, 80)}`;
}

/**
 * Per-fingerprint dedupe: the first occurrence alerts immediately; repeats
 * inside `windowMs` are only counted and reported with the next alert.
 */
export class Deduper {
  private seen = new Map<string, { lastAlert: number; pending: number; firstPending: number }>();
  constructor(private windowMs = 15 * 60_000, private maxKeys = 2000) {}

  /** Returns the number of occurrences to report if an alert should go out now, else 0. */
  hit(key: string, now: number): number {
    const e = this.seen.get(key);
    if (!e) {
      if (this.seen.size >= this.maxKeys) this.seen.delete(this.seen.keys().next().value as string);
      this.seen.set(key, { lastAlert: now, pending: 0, firstPending: now });
      return 1;
    }
    if (e.pending === 0) e.firstPending = now;
    e.pending += 1;
    if (now - e.lastAlert >= this.windowMs) {
      const n = e.pending;
      e.pending = 0;
      e.lastAlert = now;
      return n;
    }
    return 0;
  }

  /** Flush fingerprints whose window passed with pending repeats (call periodically). */
  flush(now: number): Array<{ key: string; count: number; sinceMs: number }> {
    const out: Array<{ key: string; count: number; sinceMs: number }> = [];
    for (const [key, e] of this.seen) {
      if (e.pending > 0 && now - e.lastAlert >= this.windowMs) {
        out.push({ key, count: e.pending, sinceMs: now - e.firstPending });
        e.pending = 0;
        e.lastAlert = now;
      } else if (e.pending === 0 && now - e.lastAlert > 4 * this.windowMs) {
        this.seen.delete(key);
      }
    }
    return out;
  }
}

/**
 * Global send cap (sliding hour). When over the cap messages are dropped and
 * counted; `takeSuppressed()` reports them once sending is possible again.
 */
export class RateLimiter {
  private sent: number[] = [];
  private suppressed = 0;
  constructor(private maxPerWindow = 30, private windowMs = 60 * 60_000) {}

  allow(now: number): boolean {
    this.sent = this.sent.filter((t) => now - t < this.windowMs);
    if (this.sent.length >= this.maxPerWindow) {
      this.suppressed += 1;
      return false;
    }
    this.sent.push(now);
    return true;
  }

  takeSuppressed(): number {
    const n = this.suppressed;
    this.suppressed = 0;
    return n;
  }

  peekSuppressed(): number {
    return this.suppressed;
  }
}

/** Mute switch. Recoveries are never muted (see shouldSend). */
export class MuteState {
  until = 0;
  mute(durationMs: number, now: number): number {
    this.until = now + Math.max(0, durationMs);
    return this.until;
  }
  unmute(): void {
    this.until = 0;
  }
  isMuted(now: number): boolean {
    return now < this.until;
  }
  shouldSend(kind: 'alert' | 'recovery', now: number): boolean {
    return kind === 'recovery' || !this.isMuted(now);
  }
}

/** "30m", "2h", "1d", "45" (minutes) -> ms; null when unparseable. */
export function parseDuration(s: string | undefined): number | null {
  if (!s) return 60 * 60_000;
  const m = /^(\d+)\s*([mhd]?)$/i.exec(s.trim());
  if (!m) return null;
  const n = Number(m[1]);
  const unit = (m[2] || 'm').toLowerCase();
  const ms = unit === 'd' ? n * 86_400_000 : unit === 'h' ? n * 3_600_000 : n * 60_000;
  return Math.min(ms, 7 * 86_400_000);
}

export type ProbeTransition =
  | { type: 'none' }
  | { type: 'down'; failures: number; detail: string }
  | { type: 'recovered'; downMinutes: number };

export interface ProbeState {
  consecutiveFailures: number;
  downSince?: number;
  alerted?: boolean;
  lastDetail?: string;
}

/**
 * Consecutive-failure state machine: alert once after `threshold` failures in
 * a row, then a single recovery message on the next success.
 */
export function stepProbe(
  state: ProbeState,
  ok: boolean,
  detail: string,
  now: number,
  threshold = 2,
): { state: ProbeState; transition: ProbeTransition } {
  if (ok) {
    if (state.alerted) {
      const downMinutes = Math.max(1, Math.round((now - (state.downSince ?? now)) / 60_000));
      return { state: { consecutiveFailures: 0 }, transition: { type: 'recovered', downMinutes } };
    }
    return { state: { consecutiveFailures: 0 }, transition: { type: 'none' } };
  }
  const failures = state.consecutiveFailures + 1;
  const next: ProbeState = {
    consecutiveFailures: failures,
    downSince: state.downSince ?? now,
    alerted: state.alerted,
    lastDetail: detail,
  };
  if (!state.alerted && failures >= threshold) {
    next.alerted = true;
    return { state: next, transition: { type: 'down', failures, detail } };
  }
  return { state: next, transition: { type: 'none' } };
}

/** Same-route consecutive failure counter ("errors in a row"). */
export class StreakCounter {
  private streak = new Map<string, number>();
  /** Returns the streak length after this request. */
  record(key: string, failed: boolean): number {
    if (!failed) {
      this.streak.delete(key);
      return 0;
    }
    const n = (this.streak.get(key) ?? 0) + 1;
    this.streak.set(key, n);
    if (this.streak.size > 2000) this.streak.delete(this.streak.keys().next().value as string);
    return n;
  }
}

export function p95(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)];
}
