/**
 * Production monitoring entry point (container side).
 *  - installMonitoring(): call once at boot (dependency watch + 5-min loop)
 *  - Worker snapshot: the Worker's outside watcher POSTs its probe/analytics
 *    state to /api/v2/internal/monitor/snapshot each cron run; /status reads it.
 */
import { escapeHtml } from '@/services/telegramBot';
import { parseDuration } from './alertCore';
import { alertLimiter, muteState, sendAlertAsync } from './alerts';
import { installDependencyWatch, dependencySummary } from './dependencyWatch';
import { errorsLastHour, periodicErrorFlush } from './errorWatch';
import { flushBrowserAlerts } from './browserErrors';
import { checkHeartbeats, heartbeatSummary } from './heartbeats';
import { incidentStore } from './context';
import { incidentId, type Incident } from './incidents';

export interface WorkerSnapshot {
  at: number;
  components: Array<{ name: string; up: boolean; detail?: string; downSince?: number }>;
  workerErrors?: Array<{ script: string; errors: number; requests: number; topStatus?: string }>;
  analytics?: 'ok' | 'no-token' | 'error';
}

let workerSnapshot: WorkerSnapshot | null = null;
let loop: ReturnType<typeof setInterval> | null = null;

let hydrated = false;

/**
 * Called by the Worker every minute. Returns the /mute deadline and the
 * incidents changed since the last call, which the MonitorState DO persists
 * (so they survive container restarts). `hydrated: false` asks the DO to send
 * its stored incidents back (see hydrateIncidents).
 */
export function setWorkerSnapshot(s: WorkerSnapshot): { mutedUntil: number; incidents: Incident[]; hydrated: boolean } {
  workerSnapshot = s;
  return { mutedUntil: muteState.until, incidents: incidentStore.takeDirty(), hydrated };
}

export function hydrateIncidents(list: Incident[]): number {
  let n = 0;
  for (const inc of list) {
    if (inc && typeof inc.id === 'string' && Array.isArray(inc.samples)) {
      incidentStore.merge(inc);
      n++;
    }
  }
  incidentStore.prune();
  hydrated = true;
  return n;
}

/** Probe components that are down, as incidents (persistent once down ≥15 min). */
export function componentIncidents(now = Date.now()): Incident[] {
  return (workerSnapshot?.components ?? [])
    .filter((c) => !c.up)
    .map((c) => {
      const since = c.downSince ?? now;
      const fp = `component|${c.name}`;
      return {
        id: incidentId(fp),
        fingerprint: fp,
        kind: 'dependency' as const,
        title: `${c.name} is DOWN: ${c.detail ?? ''}`,
        firstSeen: since,
        lastSeen: now,
        count: 1,
        persistent: now - since >= 15 * 60_000,
        samples: [],
        notes: [],
      };
    });
}

export function installMonitoring(): void {
  installDependencyWatch();
  if (loop) return;
  loop = setInterval(() => {
    try {
      periodicErrorFlush();
      flushBrowserAlerts();
      checkHeartbeats();
      const suppressed = alertLimiter.peekSuppressed();
      if (suppressed > 0) void sendAlertAsync(`ℹ️ ${suppressed} alerts were suppressed by the hourly cap.`);
    } catch {
      /* never throw */
    }
  }, 5 * 60_000);
  loop.unref?.();
}

export function buildStatusText(now = Date.now()): string {
  const lines: string[] = ['<b>System status</b>'];
  if (muteState.isMuted(now)) lines.push(`🔕 Alerts muted for ${Math.ceil((muteState.until - now) / 60_000)} more min`);

  if (workerSnapshot) {
    const age = Math.round((now - workerSnapshot.at) / 60_000);
    lines.push('', `<b>Uptime probes</b> (${age} min ago)`);
    for (const c of workerSnapshot.components) {
      lines.push(`${c.up ? '🟢' : '🔴'} ${escapeHtml(c.name)}${c.up ? '' : ` — ${escapeHtml(c.detail ?? 'down')}`}`);
    }
    if (workerSnapshot.analytics === 'no-token') lines.push('', 'Cloudflare Workers analytics: not configured (CF_ANALYTICS_API_TOKEN)');
    else if (workerSnapshot.workerErrors) {
      const bad = workerSnapshot.workerErrors.filter((w) => w.errors > 0);
      lines.push('', `<b>Cloudflare Workers</b> (last window)`);
      if (!bad.length) lines.push('🟢 no errors');
      for (const w of bad) lines.push(`🔴 ${escapeHtml(w.script)}: ${w.errors}/${w.requests} errors${w.topStatus ? ` (${escapeHtml(w.topStatus)})` : ''}`);
    }
  } else {
    lines.push('', 'Uptime probes: no report from the Worker yet');
  }

  const errs = errorsLastHour(now);
  lines.push('', `<b>Server errors, last hour:</b> ${errs.total}`);
  for (const [l, c] of errs.top) lines.push(`• ${escapeHtml(l)} — ${c}`);

  const deps = dependencySummary(now).filter((d) => d.calls > 0 || d.down);
  if (deps.length) {
    lines.push('', '<b>Dependencies</b> (5 min)');
    for (const d of deps) lines.push(`${d.down ? '🔴' : '🟢'} ${escapeHtml(d.name)}: ${d.failures}/${d.calls} failed`);
  }

  lines.push('', '<b>Jobs</b>');
  for (const j of heartbeatSummary(now)) {
    lines.push(`${j.ok ? '🟢' : '🔴'} ${escapeHtml(j.job)}: ${j.lastRunMin === null ? 'no run since boot' : `${j.lastRunMin} min ago`}`);
  }
  return lines.join('\n');
}

export function handleMuteCommand(arg: string | undefined, now = Date.now()): string {
  const ms = parseDuration(arg);
  if (ms === null) return 'Usage: <code>/mute 30m</code> (m, h or d; max 7d)';
  muteState.mute(ms, now);
  return `🔕 Alerts muted for ${Math.round(ms / 60_000)} min. Recoveries still come through. <code>/unmute</code> to resume.`;
}

export function handleUnmuteCommand(): string {
  muteState.unmute();
  const down = workerSnapshot?.components.filter((c) => !c.up) ?? [];
  const still = down.length ? `\nStill down: ${down.map((c) => escapeHtml(c.name)).join(', ')}` : '';
  return `🔔 Alerts back on.${still}`;
}
