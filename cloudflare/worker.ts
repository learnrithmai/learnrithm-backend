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

export default {
  /** Proxy every inbound request to the single backend container instance. */
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      const container = env.BACKEND.getByName("singleton");
      await startContainer(env, container);
      return container.fetch(request);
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
