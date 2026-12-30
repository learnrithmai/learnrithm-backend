import { BackendContainer } from "./container";
import { MonitorState, PROBE_HEADER } from "./monitor";

// Re-export so wrangler registers the Durable Object classes.
export { BackendContainer, MonitorState };

interface ContainerInstance {
  fetch(request: Request): Promise<Response>;
}
interface ContainerNamespace {
  getByName(name: string): ContainerInstance;
}
interface MonitorNamespace {
  getByName(name: string): { tick(scheduledTime: number): Promise<void> };
}
interface Env {
  BACKEND: ContainerNamespace;
  /** Outside watcher state (cloudflare/monitor.ts). */
  MONITOR: MonitorNamespace;
  /** Optional; when set it is also forwarded to the container and checked there. */
  BACKEND_INTERNAL_SECRET?: string;
  /** Key for the incidents API + monitor test hooks (x-monitor-key). */
  MONITOR_API_KEY?: string;
}

const INTERNAL_PREFIX = "/api/v2/internal/";
/** Internal paths an external fixer may reach with a valid x-monitor-key. */
const MONITOR_PUBLIC = /^\/api\/v2\/internal\/monitor\/(incidents(\/[\w-]+(\/note)?)?|notify|test-error|config|ai-usage\/report)$/;

/** Constant-time string compare (Workers have no timingSafeEqual on strings). */
export function keyMatches(got: string | null, expected: string | undefined): boolean {
  if (!got || !expected || got.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < got.length; i++) diff |= got.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

/** Headers for the Worker → container internal cron calls. */
export function internalCronHeaders(env: Env): Record<string, string> {
  const h: Record<string, string> = { "x-internal-cron": "1" };
  if (env.BACKEND_INTERNAL_SECRET) h["x-internal-secret"] = env.BACKEND_INTERNAL_SECRET;
  return h;
}

/**
 * Which internal jobs a cron firing should run. The trigger fires every 5
 * minutes; the streak sweep and engine tick run on the quarter hours (the
 * sweep is catch-up capable and idempotent, so a missed firing is recovered
 * by the next one).
 */
export function cronJobsFor(scheduledTime: number): string[] {
  const minute = new Date(scheduledTime).getUTCMinutes();
  return minute % 15 === 0 ? ["cron/streak-sweep", "cron/engine-tick"] : [];
}

// Starting the container is the Container class's job (BackendContainer.fetch
// in ./container.ts): it starts only when the container is not running and
// proxies straight through otherwise. The Worker just forwards. It used to
// call startAndWaitForPorts() itself behind a per-isolate latch, which added
// ~10-12s to the first request of every fresh isolate.

export default {
  /** Proxy every inbound request to the single backend container instance. */
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;
    const monitorKeyOk = keyMatches(request.headers.get("x-monitor-key"), env.MONITOR_API_KEY);

    // Test hook: an uncaught exception INSIDE the Worker, so Cloudflare
    // analytics counts a Worker error (verifies the CF analytics watcher).
    if (path === "/__monitor/test-worker-exception") {
      if (request.method !== "POST" || !monitorKeyOk) return new Response("Not found", { status: 404 });
      throw new Error("Monitor test: deliberate uncaught Worker exception (safe to ignore)");
    }

    // Internal routes are reachable only from scheduled() below — except the
    // incidents API / test hooks, which need the monitor key.
    if (path.startsWith(INTERNAL_PREFIX) && !(monitorKeyOk && MONITOR_PUBLIC.test(path))) {
      return new Response("Not found", { status: 404 });
    }
    // Only the Worker's own watcher may mark a request as a monitor probe.
    if (request.headers.has(PROBE_HEADER)) {
      const headers = new Headers(request.headers);
      headers.delete(PROBE_HEADER);
      request = new Request(request, { headers });
    }
    try {
      return await env.BACKEND.getByName("singleton").fetch(request);
    } catch (err) {
      // Surface the start/proxy failure in the response + tail so boot crashes
      // (container stdout isn't streamed to wrangler tail) are diagnosable.
      const detail = err instanceof Error ? err.stack || err.message : String(err);
      console.error("[backend-container] start/proxy failed:", detail);
      return new Response(
        "Container start/proxy failed:\n" + detail,
        { status: 502, headers: { "content-type": "text/plain" } }
      );
    }
  },

  /**
   * Cron Trigger (every minute — see wrangler.jsonc triggers.crons). Every run
   * the outside watcher (MonitorState) probes the backend, websites and payment
   * webhooks and alerts on Telegram; every 5th minute it also checks Cloudflare
   * Workers analytics and this handler pings the container to keep it warm. Keeps the
   * singleton container warm so the in-process node-cron schedulers in server.ts
   * fire on time, and on the quarter hours drives the streak sweep + notification
   * engine directly, so a container restart or missed node-cron tick no longer
   * drops streak reminders.
   */
  async scheduled(
    controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext
  ): Promise<void> {
    // Outside watcher: isolated so a monitor failure never blocks the jobs below.
    ctx.waitUntil(
      env.MONITOR.getByName("monitor")
        .tick(controller.scheduledTime)
        .catch((err) => console.error("[monitor] tick failed:", err instanceof Error ? err.message : String(err))),
    );
    if (new Date(controller.scheduledTime).getUTCMinutes() % 5 !== 0) return;
    ctx.waitUntil(
      (async () => {
        // No-Origin probe: allowed past enhancedOriginEnforcement. The
        // container class starts the container first if it has gone to sleep.
        const backend = env.BACKEND.getByName("singleton");
        await backend.fetch(new Request("https://keep-warm.internal/api/v2/health"));
        for (const job of cronJobsFor(controller.scheduledTime)) {
          try {
            const res = await backend.fetch(
              new Request(`https://keep-warm.internal${INTERNAL_PREFIX}${job}`, {
                method: "POST",
                headers: internalCronHeaders(env),
              }),
            );
            if (!res.ok) console.error(`[cron] ${job} -> ${res.status}`);
          } catch (err) {
            console.error(`[cron] ${job} failed:`, err instanceof Error ? err.message : String(err));
          }
        }
      })()
    );
  },
};
