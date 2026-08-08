import { BackendContainer } from "./container";

// Re-export so wrangler registers the Container (Durable Object) class.
export { BackendContainer };

// Minimal local types — avoids depending on exact container type names while
// `@cloudflare/containers` is in beta. `wrangler types` can replace these later.
interface ContainerInstance {
  startAndWaitForPorts(): Promise<void>;
  fetch(request: Request): Promise<Response>;
}
interface ContainerNamespace {
  getByName(name: string): ContainerInstance;
}
interface Env {
  BACKEND: ContainerNamespace;
}

export default {
  /** Proxy every inbound request to the single backend container instance. */
  async fetch(request: Request, env: Env): Promise<Response> {
    const container = env.BACKEND.getByName("singleton");
    // Wait for port 8080 to be accepting connections before forwarding.
    // Idempotent: returns immediately once the container is already running.
    await container.startAndWaitForPorts();
    return container.fetch(request);
  },

  /**
   * Cron Trigger (every 5 minutes — see wrangler.jsonc triggers.crons). Keeps the
   * singleton container warm so the in-process node-cron schedulers in server.ts
   * fire on time. Without this, the container sleeps after `sleepAfter` of
   * inactivity and daily jobs (emails, reconciliation, reminders) are skipped.
   */
  async scheduled(
    _controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext
  ): Promise<void> {
    ctx.waitUntil(
      (async () => {
        const container = env.BACKEND.getByName("singleton");
        await container.startAndWaitForPorts();
        // No-Origin probe: allowed past enhancedOriginEnforcement.
        await container.fetch(new Request("https://keep-warm.internal/api/v2/health"));
      })()
    );
  },
};
