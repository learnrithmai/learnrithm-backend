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
}

// Starting the container is the Container class's job (BackendContainer.fetch
// in ./container.ts): it starts only when the container is not running and
// proxies straight through otherwise. The Worker just forwards. It used to
// call startAndWaitForPorts() itself behind a per-isolate latch, which added
// ~10-12s to the first request of every fresh isolate.

export default {
  /** Proxy every inbound request to the single backend container instance. */
  async fetch(request: Request, env: Env): Promise<Response> {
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
   * fire on time.
   */
  async scheduled(
    _controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext
  ): Promise<void> {
    ctx.waitUntil(
      (async () => {
        // No-Origin probe: allowed past enhancedOriginEnforcement. The
        // container class starts the container first if it has gone to sleep.
        await env.BACKEND.getByName("singleton").fetch(
          new Request("https://keep-warm.internal/api/v2/health"),
        );
      })()
    );
  },
};
