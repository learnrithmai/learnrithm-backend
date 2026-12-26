import { describe, it, expect, vi, afterEach } from "vitest";
import express from "express";
import request from "supertest";
import monitorApiRouter from "../api/v2/monitorApi";

const app = express().use("/api/v2/internal/monitor", monitorApiRouter);

describe("GET /internal/monitor/config", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("is hidden without the monitor key", async () => {
    vi.stubEnv("MONITOR_API_KEY", "k".repeat(32));
    expect((await request(app).get("/api/v2/internal/monitor/config")).status).toBe(404);
  });

  it("reports which secrets are set, never their values", async () => {
    vi.stubEnv("MONITOR_API_KEY", "k".repeat(32));
    vi.stubEnv("CARTESIA_API_KEY", "sk_car_secret_value");
    vi.stubEnv("ANAM_API_KEY", "");
    const res = await request(app).get("/api/v2/internal/monitor/config").set("x-monitor-key", "k".repeat(32));
    expect(res.status).toBe(200);
    expect(res.body.cartesia).toBe(true);
    expect(res.body.anam).toBe(false);
    expect(JSON.stringify(res.body)).not.toContain("sk_car");
  });
});
