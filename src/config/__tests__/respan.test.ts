import { describe, it, expect, vi, afterEach, beforeEach, beforeAll } from "vitest";

const initializeMock = vi.fn().mockResolvedValue(undefined);

// Intercepts both static and dynamic imports of the ESM-only package.
vi.mock("@respan/respan", () => ({
  Respan: vi.fn().mockImplementation(() => ({ initialize: initializeMock })),
}));

// initRespan holds a module-level `initialized` flag — import a fresh copy
// per test so state never leaks between tests.
const freshInitRespan = async () => {
  vi.resetModules();
  const { initRespan } = await import("../respan.js");
  return initRespan;
};

describe("initRespan", () => {
  const ORIGINAL_NODE_ENV = process.env.NODE_ENV;

  // The first dynamic import cold-loads the module graph (@sentry/node and
  // the instrumentor packages — @traceloop + openai + otel — are heavy),
  // which can exceed vitest's 5s default test timeout — warm them once
  // before the timed tests. Importing has no side effects.
  // (Under parallel suite load the cold import can exceed the 5s default, so
  // the warm-up gets explicit headroom.)
  beforeAll(async () => {
    await import("../respan.js");
    await import("@respan/instrumentation-openai");
    await import("@respan/instrumentation-langchain");
  }, 30000);

  beforeEach(() => {
    process.env.NODE_ENV = "development";
  });

  afterEach(() => {
    delete process.env.RESPAN_API_KEY;
    process.env.NODE_ENV = ORIGINAL_NODE_ENV;
    vi.clearAllMocks();
  });

  it("no-ops (returns false) when RESPAN_API_KEY is not set", async () => {
    delete process.env.RESPAN_API_KEY;
    const initRespan = await freshInitRespan();
    const result = await initRespan();
    expect(result).toBe(false);
    expect(initializeMock).not.toHaveBeenCalled();
  });

  it("no-ops in the test environment even with a key", async () => {
    process.env.NODE_ENV = "test";
    process.env.RESPAN_API_KEY = "rk_test";
    const initRespan = await freshInitRespan();
    const result = await initRespan();
    expect(result).toBe(false);
    expect(initializeMock).not.toHaveBeenCalled();
  });

  it("initializes the Respan SDK when a key is present", async () => {
    process.env.RESPAN_API_KEY = "rk_test";
    const initRespan = await freshInitRespan();
    const result = await initRespan();
    expect(result).toBe(true);
    expect(initializeMock).toHaveBeenCalledTimes(1);
  });

  it("never throws — SDK init failure is swallowed", async () => {
    process.env.RESPAN_API_KEY = "rk_test";
    initializeMock.mockRejectedValueOnce(new Error("respan down"));
    const initRespan = await freshInitRespan();
    await expect(initRespan()).resolves.toBe(false);
  });
});
