import { BackendContainer } from "./container";

// Re-export so wrangler registers the Container (Durable Object) class.
export { BackendContainer };

interface ContainerInstance {
  fetch(request: Request): Promise<Response>;
}
interface ContainerNamespace {
  getByName(name: string): ContainerInstance;
}
interface Env {
  BACKEND: ContainerNamespace;
  /** Optional; when set it is also forwarded to the container and checked there. */
  BACKEND_INTERNAL_SECRET?: string;
}

const INTERNAL_PREFIX = "/api/v2/internal/";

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
    // Internal cron routes are reachable only from scheduled() below.
    if (new URL(request.url).pathname.startsWith(INTERNAL_PREFIX)) {
      return new Response("Not found", { status: 404 });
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
   * Cron Trigger (every 5 minutes — see wrangler.jsonc triggers.crons). Keeps the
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
