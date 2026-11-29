/**
 * GET coalescing (requestDedupMiddleware): concurrent identical JSON GETs
 * still share one handler run, and a response sent without res.json() (a 404,
 * res.send, a redirect) no longer leaves identical GETs hanging.
 */
import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { requestDedupMiddleware } from "@/middleware/rateLimiter/requestDedup";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function buildApp() {
  const calls = { json: 0, text: 0 };
  const app = express();
  app.use(requestDedupMiddleware);
  app.get("/json", async (_req, res) => {
    calls.json += 1;
    await wait(50);
    res.json({ ok: true, n: calls.json });
  });
  app.get("/text", async (_req, res) => {
    calls.text += 1;
    await wait(50);
    res.status(404).send("not here");
  });
  return { app, calls };
}

describe("requestDedupMiddleware", () => {
  it("still coalesces concurrent identical JSON GETs into one handler run", async () => {
    const { app, calls } = buildApp();
    const [a, b] = await Promise.all([request(app).get("/json"), request(app).get("/json")]);
    expect(calls.json).toBe(1);
    expect(a.body).toEqual({ ok: true, n: 1 });
    expect(b.body).toEqual({ ok: true, n: 1 });
  });

  it("answers every request when the first one isn't JSON (no hang)", async () => {
    const { app, calls } = buildApp();
    const [a, b] = await Promise.all([
      request(app).get("/text").timeout(2_000),
      request(app).get("/text").timeout(2_000),
    ]);
    expect(a.status).toBe(404);
    expect(b.status).toBe(404);
    expect(calls.text).toBe(2);
  });

  it("answers a repeat right after a non-JSON response (the discovery-probe case)", async () => {
    const { app } = buildApp();
    expect((await request(app).get("/text").timeout(2_000)).status).toBe(404);
    expect((await request(app).get("/text").timeout(2_000)).status).toBe(404);
  });

  it("answers repeats of Express's own 404 for unknown paths", async () => {
    const { app } = buildApp();
    const first = request(app).get("/.well-known/openid-configuration").timeout(2_000);
    const second = request(app).get("/.well-known/openid-configuration").timeout(2_000);
    const [a, b] = await Promise.all([first, second]);
    expect(a.status).toBe(404);
    expect(b.status).toBe(404);
  });
});
