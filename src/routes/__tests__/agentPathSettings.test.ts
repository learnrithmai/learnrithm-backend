/**
 * Jerry's Path settings route tests (web settings toggle backend).
 *
 * Mocked Prisma + mocked frontendSessionAuth (the onboardingContext.test.ts
 * pattern). The router is mounted under /agent-path with auth at the mount
 * point — the exact way routes/api/v2/index.ts mounts it. Because the REAL
 * agentPathDebug router (including its /:userId debug route) is under test,
 * these tests also pin the route ordering: GET /settings must never be
 * swallowed by GET /:userId (the bug that broke the web settings toggle).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import express from "express";

vi.mock("@/config/db/prisma", () => ({
  __esModule: true,
  default: {
    agentPathCourse: { findUnique: vi.fn(), update: vi.fn() },
    agentDecisionLog: { findFirst: vi.fn() },
  },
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
import agentPathRouter from "@/routes/api/v2/agentPathDebug";

const app = express();
app.use(express.json());
app.use("/agent-path", frontendSessionAuth, agentPathRouter);

const mocks = prisma as unknown as {
  agentPathCourse: {
    findUnique: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
  };
  agentDecisionLog: { findFirst: ReturnType<typeof vi.fn> };
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.agentPathCourse.findUnique.mockResolvedValue(null);
  mocks.agentPathCourse.update.mockResolvedValue({});
  mocks.agentDecisionLog.findFirst.mockResolvedValue(null);
});

describe("GET /agent-path/settings", () => {
  it("returns the session student's own status when a Path exists", async () => {
    mocks.agentPathCourse.findUnique.mockResolvedValue({
      userId: "u1",
      courseId: "c1",
      status: "active",
    });

    const res = await request(app).get("/agent-path/settings");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, status: "active" });
    expect(mocks.agentPathCourse.findUnique).toHaveBeenCalledWith({
      where: { userId: "u1" },
    });
    // Never consulted — proves /settings is not handled by GET /:userId.
    expect(mocks.agentDecisionLog.findFirst).not.toHaveBeenCalled();
  });

  it("returns status null when the student has no Path mapping yet", async () => {
    const res = await request(app).get("/agent-path/settings");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, status: null });
    expect(mocks.agentDecisionLog.findFirst).not.toHaveBeenCalled();
  });
});

describe("POST /agent-path/settings", () => {
  it("sets status paused, self-scoped to the session user id", async () => {
    mocks.agentPathCourse.findUnique.mockResolvedValue({
      userId: "u1",
      status: "active",
    });

    const res = await request(app)
      .post("/agent-path/settings")
      .send({ status: "paused" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, status: "paused" });
    expect(mocks.agentPathCourse.update).toHaveBeenCalledWith({
      where: { userId: "u1" },
      data: { status: "paused" },
    });
  });

  it("sets status active (resume)", async () => {
    mocks.agentPathCourse.findUnique.mockResolvedValue({
      userId: "u1",
      status: "paused",
    });

    const res = await request(app)
      .post("/agent-path/settings")
      .send({ status: "active" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, status: "active" });
    expect(mocks.agentPathCourse.update).toHaveBeenCalledWith({
      where: { userId: "u1" },
      data: { status: "active" },
    });
  });

  it("400s on an invalid status and never writes", async () => {
    const res = await request(app)
      .post("/agent-path/settings")
      .send({ status: "dismissed" });

    expect(res.status).toBe(400);
    expect(mocks.agentPathCourse.update).not.toHaveBeenCalled();
  });

  it("400s on a missing body", async () => {
    const res = await request(app).post("/agent-path/settings");

    expect(res.status).toBe(400);
    expect(mocks.agentPathCourse.update).not.toHaveBeenCalled();
  });

  it("404s when the student has no Path mapping (P2025-safe) and never writes", async () => {
    const res = await request(app)
      .post("/agent-path/settings")
      .send({ status: "paused" });

    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
    expect(mocks.agentPathCourse.update).not.toHaveBeenCalled();
  });
});

describe("GET /agent-path/:userId (debug route untouched)", () => {
  it("still resolves a real userId to the latest decision log", async () => {
    mocks.agentDecisionLog.findFirst.mockResolvedValue({ id: "log1" });

    const res = await request(app).get("/agent-path/u1");

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(mocks.agentDecisionLog.findFirst).toHaveBeenCalledTimes(1);
  });
});
