import { describe, it, expect, vi, afterEach } from "vitest";

/**
 * openaiConfig reads ENV at import time, and ENV is parsed from process.env
 * at import time — so each test mutates process.env, resets the module
 * registry, and imports a fresh copy.
 */
const freshConfig = async () => {
  vi.resetModules();
  return import("../openaiConfig.js");
};

describe("openaiConfig — direct OpenAI, no Respan gateway", () => {
  const ENV_KEYS = ["OPENAI_API_KEY", "OPENAI_BASE_URL", "RESPAN_API_KEY"] as const;

  afterEach(() => {
    for (const key of ENV_KEYS) delete process.env[key];
  });

  it("uses OPENAI_API_KEY and no baseUrl by default (direct to api.openai.com)", async () => {
    process.env.OPENAI_API_KEY = "sk-direct-key";
    const { openaiConfig } = await freshConfig();
    expect(openaiConfig.apiKey).toBe("sk-direct-key");
    expect(openaiConfig.baseUrl).toBeUndefined();
  });

  it("honors an explicit OPENAI_BASE_URL override", async () => {
    process.env.OPENAI_API_KEY = "sk-direct-key";
    process.env.OPENAI_BASE_URL = "https://my-proxy.example.com/v1";
    const { openaiConfig } = await freshConfig();
    expect(openaiConfig.baseUrl).toBe("https://my-proxy.example.com/v1");
  });

  it("RESPAN_API_KEY does NOT change the API key or inject the respan.ai gateway URL", async () => {
    process.env.OPENAI_API_KEY = "sk-openai-key";
    process.env.RESPAN_API_KEY = "rk_respan_key";
    const { openaiConfig } = await freshConfig();
    // Respan is logging-only now: it must never enter the request path.
    expect(openaiConfig.apiKey).toBe("sk-openai-key");
    expect(openaiConfig.baseUrl).toBeUndefined();
  });
});
