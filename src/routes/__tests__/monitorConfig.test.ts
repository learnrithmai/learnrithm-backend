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

vi.mock("@/services/aiUsage/usageReport", () => ({
  buildAiUsageReportText: vi.fn(async (p: string) => (["today", "daily", "weekly", "monthly", "yearly"].includes(p) ? `<b>AI usage ${p}</b>` : null)),
}));
vi.mock("@/services/telegramBot", async (orig) => ({ ...(await orig<object>()), sendTelegramMessage: vi.fn(async () => ({ sent: true })) }));

describe("POST /internal/monitor/ai-usage/report", () => {
  afterEach(() => vi.unstubAllEnvs());
  const url = "/api/v2/internal/monitor/ai-usage/report";

  it("is hidden without (or with a wrong) monitor key", async () => {
    vi.stubEnv("MONITOR_API_KEY", "k".repeat(32));
    expect((await request(app).post(`${url}?period=daily`)).status).toBe(404);
    expect((await request(app).post(`${url}?period=daily`).set("x-monitor-key", "nope")).status).toBe(404);
  });

  it("sends the report and returns its text; rejects unknown periods", async () => {
    vi.stubEnv("MONITOR_API_KEY", "k".repeat(32));
    const res = await request(app).post(`${url}?period=monthly`).set("x-monitor-key", "k".repeat(32));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ period: "monthly", sent: true, text: "<b>AI usage monthly</b>" });
    const dry = await request(app).post(`${url}?period=yearly&send=0`).set("x-monitor-key", "k".repeat(32));
    expect(dry.body.sent).toBe(false);
    expect((await request(app).post(`${url}?period=hourly`).set("x-monitor-key", "k".repeat(32))).status).toBe(400);
  });
});
