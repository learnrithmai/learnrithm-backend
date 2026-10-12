/**
 * Onboarding-context route tests (Jerry's Path cold-start upgrade).
 *
 * Mocked Prisma + mocked frontendSessionAuth (the masteryDebug.test.ts
 * pattern). The router is mounted under /onboarding-context with auth at the
 * mount point — the exact way routes/api/v2/index.ts mounts it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import express from "express";

vi.mock("@/config/db/prisma", () => ({
  __esModule: true,
  default: { userOnboardingContext: { findUnique: vi.fn(), upsert: vi.fn() } },
}));
vi.mock("@/middleware/auth/frontendSessionAuth", () => ({
  __esModule: true,
  default: (req: any, _res: any, next: any) => {
    req.user = { id: "u1" };
    next();
  },
}));

import prisma from "@/config/db/prisma";
import frontendSessionAuth from "@/middleware/auth/frontendSessionAuth";
import onboardingContextRouter from "@/routes/api/v2/onboardingContext";

const app = express();
app.use(express.json());
app.use("/onboarding-context", frontendSessionAuth, onboardingContextRouter);

const mocks = prisma as unknown as {
  userOnboardingContext: { findUnique: ReturnType<typeof vi.fn>; upsert: ReturnType<typeof vi.fn> };
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.userOnboardingContext.findUnique.mockResolvedValue(null);
  mocks.userOnboardingContext.upsert.mockImplementation(({ create }: any) => Promise.resolve(create));
});

describe("POST /onboarding-context", () => {
  it("upserts by the session user's id and returns { success: true }", async () => {
    const res = await request(app).post("/onboarding-context").send({
      subject: "Mathematics",
      educationLevel: "SS3",
      curriculum: "WAEC",
      country: "NG",
      interests: ["Algebra", "Chemistry"],
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true });
    const call = mocks.userOnboardingContext.upsert.mock.calls[0][0];
    expect(call.where).toEqual({ userId: "u1" });
    expect(call.create).toEqual({
      userId: "u1",
      subject: "Mathematics",
      educationLevel: "SS3",
      curriculum: "WAEC",
      country: "NG",
      interests: ["Algebra", "Chemistry"],
    });
    expect(call.update).toEqual({
      subject: "Mathematics",
      educationLevel: "SS3",
      curriculum: "WAEC",
      country: "NG",
      interests: ["Algebra", "Chemistry"],
    });
    expect(call.update.userId).toBeUndefined(); // userId only in where/create
  });

  it("trims strings and drops empty interest entries (loose but clean)", async () => {
    const res = await request(app)
      .post("/onboarding-context")
      .send({ subject: "  Physics  ", interests: ["  Space  ", "", "Quantum"] });
    expect(res.status).toBe(200);
    const call = mocks.userOnboardingContext.upsert.mock.calls[0][0];
    expect(call.create.subject).toBe("Physics");
    expect(call.create.interests).toEqual(["Space", "Quantum"]);
  });

  it("accepts a partial body (only some fields sent)", async () => {
    const res = await request(app).post("/onboarding-context").send({ country: "KE" });
    expect(res.status).toBe(200);
    const call = mocks.userOnboardingContext.upsert.mock.calls[0][0];
    expect(call.create).toEqual({ userId: "u1", country: "KE" });
    expect(call.update).toEqual({ country: "KE" });
  });

  it("accepts an empty body (idempotent touch-up)", async () => {
    const res = await request(app).post("/onboarding-context").send({});
    expect(res.status).toBe(200);
    expect(mocks.userOnboardingContext.upsert).toHaveBeenCalledTimes(1);
  });

  it("400s when interests is longer than 10 (no upsert fired)", async () => {
    const res = await request(app)
      .post("/onboarding-context")
      .send({ interests: Array.from({ length: 11 }, (_, i) => `Topic ${i + 1}`) });
    expect(res.status).toBe(400);
    expect(mocks.userOnboardingContext.upsert).not.toHaveBeenCalled();
  });

  it("400s when a field is not a string", async () => {
    const res = await request(app).post("/onboarding-context").send({ subject: 42 });
    expect(res.status).toBe(400);
    expect(mocks.userOnboardingContext.upsert).not.toHaveBeenCalled();
  });

  it("400s when interests is not a string array", async () => {
    const res = await request(app).post("/onboarding-context").send({ interests: "Algebra" });
    expect(res.status).toBe(400);
    const res2 = await request(app).post("/onboarding-context").send({ interests: [1, 2] });
    expect(res2.status).toBe(400);
    expect(mocks.userOnboardingContext.upsert).not.toHaveBeenCalled();
  });
});

describe("GET /onboarding-context", () => {
  it("returns the session user's own context", async () => {
    const row = {
      userId: "u1",
      subject: "Mathematics",
      educationLevel: "SS3",
      curriculum: "WAEC",
      country: "NG",
      interests: ["Algebra"],
    };
    mocks.userOnboardingContext.findUnique.mockResolvedValue(row);
    const res = await request(app).get("/onboarding-context");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, context: row });
    expect(mocks.userOnboardingContext.findUnique).toHaveBeenCalledWith({ where: { userId: "u1" } });
  });

  it("returns context: null when the student has none yet", async () => {
    const res = await request(app).get("/onboarding-context");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, context: null });
  });
});
