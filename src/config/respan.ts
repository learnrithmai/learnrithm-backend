// src/config/respan.ts
import * as Sentry from "@sentry/node";
import logger from "@/utils/chalkLogger";

let initialized = false;
let langChainCallbacks: unknown[] = [];

/**
 * Callbacks to inject into LangChain runnables so Respan traces them (see
 * streamChat in langchain-chat-service). Empty when tracing is off — always
 * safe to spread into a RunnableConfig.
 */
export const getRespanLangChainCallbacks = (): unknown[] => langChainCallbacks;

/**
 * Initialize Respan LLM tracing (logging-only).
 *
 * Respan is NOT in the request path — AI calls go direct to OpenAI. The SDK
 * instruments LLM calls and ships spans (prompts, responses, tokens, cost,
 * latency) to the Respan platform in the background.
 *
 * Instrumentors are passed EXPLICITLY (which disables auto-discovery) because
 * LangChain needs its own: @langchain/openai bundles a private openai v6 copy
 * (nested node_modules), so the openai v4 instrumentor can never see its
 * calls. The LangChain instrumentor hooks LangChain's own classes instead.
 *
 * Must be called after dotenv has loaded env vars. Guarded so it can never
 * block or crash boot: no key → no-op; SDK failure → swallowed and logged.
 */
export const initRespan = async (): Promise<boolean> => {
  if (initialized) return true;

  const apiKey = process.env.RESPAN_API_KEY;
  if (!apiKey || process.env.NODE_ENV === "test") return false;

  try {
    // ESM-only packages in a CommonJS codebase — dynamic imports required.
    const [{ Respan }, { OpenAIInstrumentor }, { LangChainInstrumentor }] =
      await Promise.all([
        import("@respan/respan"),
        import("@respan/instrumentation-openai"),
        import("@respan/instrumentation-langchain"),
      ]);
    const respan = new Respan({
      instrumentations: [new OpenAIInstrumentor(), new LangChainInstrumentor()],
    });
    await respan.initialize();
    initialized = true;
    // Expose the LangChain callback handler for runnable invocations — the
    // only way LangChain runs get traced (its nested openai v6 client can't be
    // reached by the openai instrumentor).
    const { getCallbackHandler } = await import("@respan/instrumentation-langchain");
    langChainCallbacks = [getCallbackHandler()];
    logger.success("Respan", "LLM tracing initialized (calls go direct to OpenAI)");
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    Sentry.addBreadcrumb({
      category: "respan",
      message: `Respan tracing init failed: ${message}`,
      level: "warning",
    });
    logger.warn("Respan tracing init failed — continuing without it", message);
    return false;
  }
};
