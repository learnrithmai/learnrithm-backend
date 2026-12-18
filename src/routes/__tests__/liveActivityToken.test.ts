import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import express from "express";

let authed = true;
vi.mock("@/middleware/auth/frontendSessionAuth", () => ({
  __esModule: true,
  default: (req: any, res: any, next: any) => {
    if (!authed) return res.status(401).json({ success: false });
    req.user = { id: "u1" };
    next();
  },
}));
vi.mock("@/config/db/prisma", () => ({ __esModule: true, default: {} }));

import frontendSessionAuth from "@/middleware/auth/frontendSessionAuth";
import liveActivityRouter from "@/routes/api/v2/liveActivity";
import { __setRunCommandForTests, LIVE_ACTIVITY_COLLECTION, findTokensForJob } from "@/services/notifications/liveActivityTokens";

const app = express();
app.use(express.json());
app.use("/notifications", frontendSessionAuth, liveActivityRouter);

const run = vi.fn(async (_cmd: any): Promise<any> => ({ ok: 1 }));
const valid = { activityId: "act-1", pushToken: "AB".repeat(32), kind: "course", jobId: "job_1", title: "Algebra" };

beforeEach(() => { authed = true; run.mockClear(); __setRunCommandForTests(run); });

describe("POST /notifications/live-activity-token", () => {
  it("requires auth", async () => {
    authed = false;
    expect((await request(app).post("/notifications/live-activity-token").send(valid)).status).toBe(401);
    expect(run).not.toHaveBeenCalled();
  });

  it("validates the body", async () => {
    for (const body of [{ ...valid, pushToken: "not-hex!" }, { ...valid, kind: "lesson" }, { pushToken: valid.pushToken, kind: "course" }]) {
      expect((await request(app).post("/notifications/live-activity-token").send(body)).status).toBe(400);
    }
    expect(run).not.toHaveBeenCalled();
  });

  it("stores an owner-scoped token with a TTL", async () => {
    const res = await request(app).post("/notifications/live-activity-token").send(valid);
    expect(res.status).toBe(201);
    expect(res.body.data.activityId).toBe("act-1");
    const cmds = run.mock.calls.map((c) => c[0]);
    expect(cmds[0]).toMatchObject({ createIndexes: LIVE_ACTIVITY_COLLECTION });
    expect(cmds[0].indexes[0]).toMatchObject({ key: { expiresAt: 1 }, expireAfterSeconds: 0 });
    const upd = cmds[1].updates[0];
    expect(upd.q).toEqual({ _id: "u1:act-1" });
    expect(upd.upsert).toBe(true);
    expect(upd.u.$set).toMatchObject({ userId: "u1", pushToken: "ab".repeat(32), kind: "course", jobId: "job_1", title: "Algebra" });
    expect(upd.u.$set.expiresAt.$date).toEqual(expect.any(String));
  });

  it("looks tokens up scoped to the job owner", async () => {
    run.mockResolvedValueOnce({ cursor: { firstBatch: [{ _id: "u1:a" }] } });
    expect(await findTokensForJob("u1", "course", "job_1")).toHaveLength(1);
    expect(run.mock.calls[0][0].filter).toMatchObject({ userId: "u1", kind: "course", $or: [{ jobId: "job_1" }, { jobId: null }] });
  });
});
