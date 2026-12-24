/**
 * OUTSIDE WATCHER — runs in the Worker (not the container), so it still works
 * when the container, Mongo or Express is down.
 *
 * MonitorState is a tiny SQLite-backed Durable Object (one instance, "monitor")
 * that owns all watcher state across cron runs: consecutive probe failures,
 * down-since, Cloudflare analytics streaks, the alert rate limit and the mute
 * deadline mirrored from the container's /mute command. Being one DO, runs are
 * serialized, so overlapping cron firings can't double-alert.
 */
import { DurableObject } from "cloudflare:workers";
import type { ProbeState } from "../src/services/monitoring/alertCore";
import { INCIDENT_TTL_MS, MAX_INCIDENTS, type Incident } from "../src/services/monitoring/incidents";
import {
  escapeHtml,
  evaluateWorkerWindows,
  groupWorkerRows,
  stepAll,
  type ProbeResult,
  type ScriptWindow,
  type WorkerRow,
} from "./monitorLogic";

export const PROBE_HEADER = "x-learnrithm-monitor-probe";
const ACCOUNT_ID = "bb503410c147388778b988618d8a01bc";
const MAX_ALERTS_PER_HOUR = 30;

interface ContainerNamespace { getByName(name: string): { fetch(r: Request): Promise<Response> } }

export interface MonitorEnv {
  BACKEND: ContainerNamespace;
  BACKEND_INTERNAL_SECRET?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_SIGNUP_CHAT_ID?: string;
  TELEGRAM_ALERTS_CHAT_ID?: string;
  /** Account Analytics: Read token for the GraphQL Analytics API (optional). */
  CF_ANALYTICS_API_TOKEN?: string;
  /** Extra URLs to probe, comma separated (e.g. the admin dashboard). */
  MONITOR_EXTRA_URLS?: string;
}

interface Stored {
  probes: Record<string, ProbeState>;
  workerStreaks: Record<string, { n: number; alerted?: boolean }>;
  sent: number[];
  suppressed: number;
  mutedUntil: number;
  noTokenNoticeSent?: boolean;
  lastWorkerWindows?: ScriptWindow[];
  analytics?: "ok" | "no-token" | "error";
}

const EMPTY: Stored = { probes: {}, workerStreaks: {}, sent: [], suppressed: 0, mutedUntil: 0 };

async function timed(p: Promise<Response>, ms: number): Promise<Response> {
  let t: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, rej) => { t = setTimeout(() => rej(new Error(`timeout after ${ms / 1000}s`)), ms); });
  try { return await Promise.race([p, timeout]); } finally { if (t) clearTimeout(t); }
}

export class MonitorState extends DurableObject<MonitorEnv> {
  private async load(): Promise<Stored> {
    return { ...EMPTY, ...((await this.ctx.storage.get<Stored>("state")) ?? {}) };
  }

  private async send(s: Stored, text: string, kind: "alert" | "recovery" = "alert"): Promise<void> {
    try {
      const now = Date.now();
      if (kind === "alert" && now < s.mutedUntil) return;
      s.sent = s.sent.filter((t) => now - t < 3_600_000);
      if (s.sent.length >= MAX_ALERTS_PER_HOUR) { s.suppressed += 1; return; }
      const token = this.env.TELEGRAM_BOT_TOKEN;
      const chat = this.env.TELEGRAM_ALERTS_CHAT_ID || this.env.TELEGRAM_SIGNUP_CHAT_ID;
      if (!token || !chat) return;
      s.sent.push(now);
      const suffix = s.suppressed ? `\n\n<i>(${s.suppressed} alerts suppressed by the hourly cap)</i>` : "";
      s.suppressed = 0;
      await timed(fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: chat, text: (text + suffix).slice(0, 4000), parse_mode: "HTML", disable_web_page_preview: true }),
      }), 10_000);
    } catch {
      /* Telegram failures are swallowed */
    }
  }

  // ── probes ────────────────────────────────────────────────────

  private backend(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set(PROBE_HEADER, "1");
    return this.env.BACKEND.getByName("singleton").fetch(new Request(`https://monitor.internal${path}`, { ...init, headers }));
  }

  private async probeAll(): Promise<{ results: ProbeResult[]; redis?: ProbeResult }> {
    const results: ProbeResult[] = [];
    let redis: ProbeResult | undefined;

    const run = async (name: string, fn: () => Promise<Response>, ok: (r: Response) => boolean, ms = 15_000) => {
      const started = Date.now();
      try {
        const res = await timed(fn(), ms);
        const good = ok(res);
        results.push({ name, ok: good, detail: good ? `${res.status}` : `HTTP ${res.status} in ${((Date.now() - started) / 1000).toFixed(1)}s` });
        return res;
      } catch (e) {
        results.push({ name, ok: false, detail: e instanceof Error ? e.message.slice(0, 120) : "error" });
        return undefined;
      }
    };

    const deep = await run("Backend API + MongoDB", () => this.backend("/api/v2/health/deep"), (r) => r.status === 200, 25_000);
    try {
      const body = deep ? ((await deep.clone().json()) as { checks?: Record<string, unknown> }) : undefined;
      const r = body?.checks?.redis as { ok?: boolean; error?: string } | string | undefined;
      if (r && typeof r === "object") redis = { name: "Redis", ok: !!r.ok, detail: r.error ?? "PING failed" };
      const db = body?.checks?.database as { ok?: boolean; error?: string } | undefined;
      if (db && !db.ok) results[results.length - 1].detail = `MongoDB: ${db.error ?? "down"}`;
    } catch { /* non-JSON body */ }

    // Payment webhooks: an UNSIGNED request must be refused with 4xx. A 5xx or
    // timeout means real webhooks would fail too (or the secret is missing).
    const webhook = (name: string, path: string) =>
      run(name, () => this.backend(path, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }),
        (r) => r.status >= 400 && r.status < 500 && r.status !== 429);
    await Promise.all([
      webhook("Polar webhook", "/api/v2/payment/polar/webhook"),
      webhook("Paystack webhook", "/v2/payment/paystack/webhook"),
      webhook("RevenueCat webhook", "/api/webhooks/revenuecat"),
    ]);

    const urls = ["https://learnrithm.com", "https://app.learnrithm.com",
      ...(this.env.MONITOR_EXTRA_URLS ?? "").split(",").map((u) => u.trim()).filter(Boolean)];
    await Promise.all(urls.map((u) =>
      run(u.replace(/^https?:\/\//, ""), () => fetch(u, { redirect: "follow", headers: { "user-agent": "learnrithm-uptime" } }), (r) => r.status < 500)));

    return { results, redis };
  }

  // ── Cloudflare analytics ──────────────────────────────────────

  private async workerWindows(now: number): Promise<ScriptWindow[] | "no-token" | "error"> {
    const token = this.env.CF_ANALYTICS_API_TOKEN;
    if (!token) return "no-token";
    // Analytics lag ~1-2 min: look at the 5-min window ending 2 min ago.
    const end = new Date(now - 2 * 60_000).toISOString();
    const start = new Date(now - 7 * 60_000).toISOString();
    const q = `query($a: string!, $s: Time!, $e: Time!) { viewer { accounts(filter: {accountTag: $a}) {
      workersInvocationsAdaptive(limit: 1000, filter: {datetime_geq: $s, datetime_leq: $e}) {
        sum { requests errors } dimensions { scriptName status } } } } }`;
    try {
      const res = await timed(fetch("https://api.cloudflare.com/client/v4/graphql", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ query: q, variables: { a: ACCOUNT_ID, s: start, e: end } }),
      }), 15_000);
      const json = (await res.json()) as any;
      if (!res.ok || json?.errors?.length) return "error";
      const rows: WorkerRow[] = (json?.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive ?? []).map((r: any) => ({
        script: String(r.dimensions?.scriptName ?? "?"),
        status: String(r.dimensions?.status ?? "?"),
        requests: Number(r.sum?.requests ?? 0),
        errors: Number(r.sum?.errors ?? 0),
      }));
      return groupWorkerRows(rows);
    } catch {
      return "error";
    }
  }

  // ── incidents (durable copy of the container's store) ────────

  private async persistIncidents(list: Incident[], now: number, prune: boolean): Promise<void> {
    const entries: Record<string, Incident> = {};
    for (const inc of list.slice(0, MAX_INCIDENTS)) if (inc?.id) entries[`inc:${inc.id}`] = inc;
    if (Object.keys(entries).length) await this.ctx.storage.put(entries);
    if (!prune) return;
    const all = [...(await this.ctx.storage.list<Incident>({ prefix: "inc:" })).entries()];
    const drop = all.filter(([, i]) => now - i.lastSeen > INCIDENT_TTL_MS).map(([k]) => k);
    const live = all.filter(([k]) => !drop.includes(k)).sort((a, b) => b[1].lastSeen - a[1].lastSeen);
    drop.push(...live.slice(MAX_INCIDENTS).map(([k]) => k));
    if (drop.length) await this.ctx.storage.delete(drop.slice(0, 128));
  }

  private async hydrateContainer(): Promise<void> {
    const incidents = [...(await this.ctx.storage.list<Incident>({ prefix: "inc:" })).values()];
    await timed(this.backend("/api/v2/internal/monitor/hydrate", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-internal-cron": "1",
        ...(this.env.BACKEND_INTERNAL_SECRET ? { "x-internal-secret": this.env.BACKEND_INTERNAL_SECRET } : {}),
      },
      body: JSON.stringify({ incidents }),
    }), 10_000);
  }

  // ── tick ──────────────────────────────────────────────────────

  async tick(scheduledTime: number): Promise<void> {
    const s = await this.load();
    const now = Date.now();
    const minute = new Date(scheduledTime).getUTCMinutes();

    // 1. Uptime probes (every run).
    const { results, redis } = await this.probeAll();
    const all = redis ? [...results, redis] : results;
    const step = stepAll(s.probes, all, now);
    s.probes = step.states;
    for (const d of step.down) await this.send(s, `🔴 <b>DOWN: ${escapeHtml(d.name)}</b>\n${escapeHtml(d.detail)}\n(failed 2 checks in a row)`);
    for (const r of step.recovered) await this.send(s, `🟢 <b>${escapeHtml(r.name)} recovered</b> after ${r.downMinutes} min`, "recovery");

    // 2. Cloudflare Workers error watch (every 5 min).
    if (minute % 5 === 0) {
      const w = await this.workerWindows(now);
      if (w === "no-token") {
        s.analytics = "no-token";
        if (!s.noTokenNoticeSent) {
          s.noTokenNoticeSent = true;
          await this.send(s, "ℹ️ Cloudflare Workers error watch is off: add the <code>CF_ANALYTICS_API_TOKEN</code> Worker secret (Account Analytics: Read) to turn it on.");
        }
      } else if (w === "error") {
        s.analytics = "error";
      } else {
        s.analytics = "ok";
        s.lastWorkerWindows = w;
        const ev = evaluateWorkerWindows(w, s.workerStreaks);
        s.workerStreaks = ev.streaks;
        if (ev.alerts.length) {
          const lines = ev.alerts.map((a) => `• <b>${escapeHtml(a.script)}</b>: ${a.errors} errors / ${a.requests} requests${a.topStatus ? ` — mostly ${escapeHtml(a.topStatus)}` : ""}`);
          await this.send(s, `🔴 <b>Cloudflare Worker errors</b> (last 5 min)\n${lines.join("\n")}`);
        }
        for (const r of ev.recovered) await this.send(s, `🟢 Worker <b>${escapeHtml(r)}</b>: no errors in the last window`, "recovery");
      }
    }

    // 3. Report to the container (for /status) and pick up the /mute deadline.
    try {
      const res = await timed(this.backend("/api/v2/internal/monitor/snapshot", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-internal-cron": "1",
          ...(this.env.BACKEND_INTERNAL_SECRET ? { "x-internal-secret": this.env.BACKEND_INTERNAL_SECRET } : {}),
        },
        body: JSON.stringify({
          components: all.map((r) => ({ name: r.name, up: !s.probes[r.name]?.alerted, detail: r.detail, downSince: s.probes[r.name]?.downSince })),
          workerErrors: s.lastWorkerWindows,
          analytics: s.analytics,
        }),
      }), 10_000);
      if (res.ok) {
        const j = (await res.json()) as { mutedUntil?: number; incidents?: Incident[]; hydrated?: boolean };
        if (typeof j.mutedUntil === "number") s.mutedUntil = j.mutedUntil;
        await this.persistIncidents(j.incidents ?? [], now, minute % 5 === 0);
        if (j.hydrated === false) await this.hydrateContainer();
      }
    } catch { /* container down: keep last known mute */ }

    await this.ctx.storage.put("state", s);
  }
}
