import { BackendContainer, buildContainerEnv } from "./container";

// Re-export so wrangler registers the Container (Durable Object) class.
export { BackendContainer };

interface ContainerInstance {
  startAndWaitForPorts(options?: {
    cancellationOptions?: { portReadyTimeoutMS?: number };
    startOptions?: { envVars?: Record<string, string> };
  }): Promise<void>;
  fetch(request: Request): Promise<Response>;
}
interface ContainerNamespace {
  getByName(name: string): ContainerInstance;
}
interface Env {
  BACKEND: ContainerNamespace;
}

// Shared start call: wait for port 8080 (60s, since server.ts awaits the Mongo
// connect before listening) and forward vars+secrets into the container process.
function startContainer(env: Env, container: ContainerInstance) {
  return container.startAndWaitForPorts({
    cancellationOptions: { portReadyTimeoutMS: 60000 },
    startOptions: { envVars: buildContainerEnv(env as unknown as Record<string, unknown>) },
  });
}

// Per-isolate "already started" latch. startAndWaitForPorts runs a port-wait
// poll loop and a blockConcurrencyWhile(onStart) on EVERY call — outside the
// SDK's if-running fast path — which serialized every request behind a ~12s
// delay (observed in prod: even trivial 404s took 12-23s, stacking per
// request, while container uptime stayed monotonic — the container was never
// the problem; the repeated start path was). Once this isolate has started
// the container once, the SDK monitor keeps it alive and we can proxy
// directly. A fresh isolate (or a container that slept >30m and stopped)
// falls back to the full start path.
const startedIsolates = new WeakSet<object>();

export default {
  /** Proxy every inbound request to the single backend container instance. */
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      const container = env.BACKEND.getByName("singleton");
      if (!startedIsolates.has(env.BACKEND)) {
        await startContainer(env, container);
        startedIsolates.add(env.BACKEND);
      }
      return container.fetch(request);
    } catch (err) {
      // Surface the start/proxy failure in the response + tail so boot crashes
      // (container stdout isn't streamed to wrangler tail) are diagnosable.
      const detail = err instanceof Error ? err.stack || err.message : String(err);
      console.error("[backend-container] start/proxy failed:", detail);
      // The container may have stopped/sleep-restarted since the latch was
      // set — clear it so the next request re-runs the full start path.
      startedIsolates.delete(env.BACKEND);
      return new Response(
        "Container start/proxy failed:\n" + detail,
        { status: 502, headers: { "content-type": "text/plain" } }
      );
    }
  },

  /**
   * Cron Trigger (every 5 minutes — see wrangler.jsonc triggers.crons). Keeps the
   * singleton container warm so the in-process node-cron schedulers in server.ts
   * fire on time, and forwards env on the first start.
   */
  async scheduled(
    _controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext
  ): Promise<void> {
    ctx.waitUntil(
      (async () => {
        const container = env.BACKEND.getByName("singleton");
        await startContainer(env, container);
        // No-Origin probe: allowed past enhancedOriginEnforcement.
        await container.fetch(new Request("https://keep-warm.internal/api/v2/health"));
      })()
    );
  },
};
