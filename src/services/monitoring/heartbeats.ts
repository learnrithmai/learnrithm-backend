/**
 * JOB HEARTBEATS: each scheduled job records a beat when it finishes (ok or
 * failed). checkHeartbeats() (every 5 min) alerts when a job missed its
 * expected run, or its last run failed. Grace starts at process boot so a
 * fresh container doesn't flag jobs that simply haven't had a chance to run.
 */
import { escapeHtml } from '@/services/telegramBot';
import { sanitizeMessage } from './alertCore';
import { sendAlert } from './alerts';
import { buildRecord } from './incidents';
import { captureRecord, deploySha } from './context';

/** Max expected gap between runs (ms), with slack. */
export const JOB_SCHEDULE: Record<string, number> = {
  'streak-sweep': 35 * 60_000, // Worker cron every 15m + node-cron :07/:37
  'engine-tick': 35 * 60_000, // Worker cron every 15m + node-cron
  'study-pushes': 35 * 60_000, // node-cron every 15m
  'expiry-sweep': 26 * 3_600_000, // daily 04:17 UTC
  'reconcile': 26 * 3_600_000, // daily 00:00 UTC
  'daily-digest': 26 * 3_600_000, // daily 23:59 Lagos
};

interface Beat { at: number; ok: boolean; error?: string; alerted?: 'missed' | 'failed' }
const beats = new Map<string, Beat>();
let bootAt = Date.now();

export function heartbeat(job: string, ok = true, error?: unknown, now = Date.now()): void {
  try {
    const prev = beats.get(job);
    beats.set(job, { at: now, ok, error: error === undefined ? undefined : sanitizeMessage(error, 120) });
    if (ok && prev?.alerted) sendAlert(`🟢 Job <b>${escapeHtml(job)}</b> is running again`, 'recovery');
    if (!ok) captureRecord({ ...buildRecord({ kind: 'job', sha: deploySha(), error: error ?? 'failed', now }), route: job });
    if (!ok && prev?.alerted !== 'failed') {
      beats.get(job)!.alerted = 'failed';
      sendAlert(`🟠 Job <b>${escapeHtml(job)}</b> failed${error ? `: ${escapeHtml(sanitizeMessage(error, 120))}` : ''}`);
    }
  } catch {
    /* never throw */
  }
}

/** Wrap a job function so it records success/failure without changing its result. */
export async function withHeartbeat<T>(job: string, fn: () => Promise<T>): Promise<T> {
  try {
    const out = await fn();
    heartbeat(job, true);
    return out;
  } catch (err) {
    heartbeat(job, false, err);
    throw err;
  }
}

export function checkHeartbeats(now = Date.now()): void {
  try {
    for (const [job, maxGap] of Object.entries(JOB_SCHEDULE)) {
      const b = beats.get(job);
      const last = b?.at ?? bootAt;
      if (now - last > maxGap && b?.alerted !== 'missed') {
        const mins = Math.round((now - last) / 60_000);
        sendAlert(`⏰ Job <b>${escapeHtml(job)}</b> missed its run — ${b ? `last ran ${mins} min ago` : `no run in ${mins} min since boot`}`);
        if (b) b.alerted = 'missed';
        else beats.set(job, { at: last, ok: false, alerted: 'missed' });
      }
    }
  } catch {
    /* never throw */
  }
}

export function heartbeatSummary(now = Date.now()): Array<{ job: string; lastRunMin: number | null; ok: boolean }> {
  return Object.keys(JOB_SCHEDULE).map((job) => {
    const b = beats.get(job);
    return { job, lastRunMin: b ? Math.round((now - b.at) / 60_000) : null, ok: b ? b.ok : true };
  });
}

export function __resetHeartbeats(now = Date.now()): void {
  beats.clear();
  bootAt = now;
}
