/**
 * Pure logic for the Worker-side outside watcher (no Workers runtime imports,
 * so vitest can load it). The Durable Object in ./monitor.ts does the I/O.
 */
import { stepProbe, type ProbeState } from "../src/services/monitoring/alertCore";

export interface ProbeResult { name: string; ok: boolean; detail: string }

export interface WorkerRow { script: string; status: string; requests: number; errors: number }
export interface ScriptWindow { script: string; requests: number; errors: number; topStatus?: string }

/** Single-window threshold that alerts immediately. */
export const WORKER_SPIKE_ERRORS = 20;

export function groupWorkerRows(rows: WorkerRow[]): ScriptWindow[] {
  const by = new Map<string, { requests: number; errors: number; statuses: Map<string, number> }>();
  for (const r of rows) {
    let g = by.get(r.script);
    if (!g) {
      g = { requests: 0, errors: 0, statuses: new Map() };
      by.set(r.script, g);
    }
    g.requests += r.requests;
    g.errors += r.errors;
    if (r.errors > 0 || (r.status !== "success" && r.status !== "clientDisconnected")) {
      g.statuses.set(r.status, (g.statuses.get(r.status) ?? 0) + Math.max(r.errors, 1));
    }
  }
  return [...by.entries()].map(([script, g]) => {
    const top = [...g.statuses.entries()].sort((a, b) => b[1] - a[1])[0];
    return { script, requests: g.requests, errors: g.errors, topStatus: top?.[0] };
  });
}

/**
 * Alert when a script has errors in 2+ consecutive windows, or a spike in
 * one window. Returns the scripts to alert on and the new streak map. A
 * recovery is reported once a previously alerted script has a clean window.
 */
export function evaluateWorkerWindows(
  windows: ScriptWindow[],
  streaks: Record<string, { n: number; alerted?: boolean }>,
): {
  alerts: ScriptWindow[];
  recovered: string[];
  streaks: Record<string, { n: number; alerted?: boolean }>;
} {
  const next: Record<string, { n: number; alerted?: boolean }> = {};
  const alerts: ScriptWindow[] = [];
  const recovered: string[] = [];
  const seen = new Set<string>();
  for (const w of windows) {
    seen.add(w.script);
    const prev = streaks[w.script] ?? { n: 0 };
    if (w.errors > 0) {
      const n = prev.n + 1;
      const fire = n >= 2 || w.errors >= WORKER_SPIKE_ERRORS;
      next[w.script] = { n, alerted: prev.alerted || fire };
      // Re-alert every 6 windows (30 min) while it keeps failing.
      if (fire && (!prev.alerted || n % 6 === 0)) alerts.push(w);
    } else if (prev.alerted) {
      recovered.push(w.script);
    }
  }
  // Scripts with no traffic this window: treat as clean.
  for (const [script, s] of Object.entries(streaks)) {
    if (!seen.has(script) && s.alerted) recovered.push(script);
  }
  return { alerts, recovered, streaks: next };
}

export function stepAll(
  states: Record<string, ProbeState>,
  results: ProbeResult[],
  now: number,
  threshold = 2,
): {
  states: Record<string, ProbeState>;
  down: Array<{ name: string; detail: string }>;
  recovered: Array<{ name: string; downMinutes: number }>;
} {
  const out: Record<string, ProbeState> = {};
  const down: Array<{ name: string; detail: string }> = [];
  const recovered: Array<{ name: string; downMinutes: number }> = [];
  for (const r of results) {
    const { state, transition } = stepProbe(states[r.name] ?? { consecutiveFailures: 0 }, r.ok, r.detail, now, threshold);
    out[r.name] = state;
    if (transition.type === "down") down.push({ name: r.name, detail: transition.detail });
    if (transition.type === "recovered") recovered.push({ name: r.name, downMinutes: transition.downMinutes });
  }
  return { states: out, down, recovered };
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
