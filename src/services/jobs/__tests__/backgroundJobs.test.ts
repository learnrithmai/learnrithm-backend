import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Request, Response } from "express";

vi.mock("@/services/notificationRouter", () => ({
  sendNotification: vi.fn(async () => ({ success: true })),
  NotificationType: { TOPICS_READY: "topics_ready", QUIZ_READY: "quiz_ready", LESSON_READY: "lesson_ready" },
}));
vi.mock("@/services/jobs/jobStore", () => ({ installJobPersistence: () => {} }));

import jobManager from "@/services/jobs/jobManager";
import {
  startHandlerJob,
  withAsyncJob,
  isAsyncRequest,
  markJobPolled,
  __setNotifierForTests,
} from "@/services/jobs/backgroundJobs";

const notifier = vi.fn(async () => ({ success: true }) as never);

function req(body: Record<string, unknown> = {}, headers: Record<string, string> = {}): Request {
  return { body, headers, user: { id: "user-1" } } as unknown as Request;
}

function realRes() {
  const r: { statusCode: number; body: unknown } = { statusCode: 200, body: undefined };
  const res = {
    status(c: number) { r.statusCode = c; return res; },
    json(b: unknown) { r.body = b; return res; },
  };
  return { res: res as unknown as Response, r };
}

beforeEach(() => {
  notifier.mockClear();
  __setNotifierForTests(notifier as never);
});

describe("isAsyncRequest", () => {
  it("is opt-in via body flag or header", () => {
    expect(isAsyncRequest(req())).toBe(false);
    expect(isAsyncRequest(req({ async: true }))).toBe(true);
    expect(isAsyncRequest(req({}, { "x-async-job": "1" }))).toBe(true);
  });
});

describe("startHandlerJob", () => {
  it("saves the handler's JSON as the job result and sends a push", async () => {
    const { jobId, finished } = startHandlerJob("topics", "user-1", req(), async (_q, res) => {
      await new Promise((r) => setTimeout(r, 5));
      res.json({ topics: ["a", "b"] });
    }, "Biology");
    expect(jobManager.getJob(jobId)?.status).toBe("processing");
    await finished;
    const job = jobManager.getJob(jobId, "user-1");
    expect(job?.status).toBe("completed");
    expect(job?.result).toEqual({ topics: ["a", "b"] });
    expect(notifier).toHaveBeenCalledWith(
      "topics_ready", "user-1", expect.any(String), expect.stringContaining("Biology"),
      { type: "topics", jobId },
    );
  });

  it("fails the job on an error status and does not push", async () => {
    const { jobId, finished } = startHandlerJob("quiz", "user-1", req(), async (_q, res) => {
      res.status(403).json({ error: "Quota reached" });
    });
    await finished;
    const job = jobManager.getJob(jobId);
    expect(job?.status).toBe("failed");
    expect(job?.error).toBe("Quota reached");
    expect(job?.errorDetails).toEqual({ httpStatus: 403, body: { error: "Quota reached" } });
    expect(notifier).not.toHaveBeenCalled();
  });

  it("fails the job when the handler throws", async () => {
    const { jobId, finished } = startHandlerJob("lesson", "user-1", req(), async () => {
      throw new Error("upstream down");
    });
    await finished;
    expect(jobManager.getJob(jobId)?.status).toBe("failed");
    expect(jobManager.getJob(jobId)?.error).toBe("upstream down");
  });

  it("skips the push when the app is polling the job", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { jobId, finished } = startHandlerJob("lesson", "user-1", req(), async (_q, res) => {
      await gate;
      res.json({ content: "x" });
    });
    markJobPolled(jobId);
    release();
    await finished;
    expect(jobManager.getJob(jobId)?.status).toBe("completed");
    expect(notifier).not.toHaveBeenCalled();
  });

  it("keeps a user cancel", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { jobId, finished } = startHandlerJob("topics", "user-1", req(), async (_q, res) => {
      await gate;
      res.json({ ok: true });
    });
    jobManager.cancelJob(jobId, "user-1");
    release();
    await finished;
    expect(jobManager.getJob(jobId)?.error).toBe("Cancelled by user");
  });

  it("is owner-scoped", async () => {
    const { jobId, finished } = startHandlerJob("topics", "user-1", req(), async (_q, res) => { res.json({}); });
    await finished;
    expect(jobManager.getJob(jobId, "someone-else")).toBeNull();
  });
});

describe("withAsyncJob", () => {
  it("runs synchronously by default", async () => {
    const handler = vi.fn(async (_q: Request, res: Response) => { res.json({ sync: true }); });
    const { res, r } = realRes();
    await withAsyncJob("topics", handler)(req(), res, vi.fn());
    expect(r.body).toEqual({ sync: true });
  });

  it("answers 202 with a jobId in async mode", async () => {
    const handler = vi.fn(async (_q: Request, res: Response) => { res.json({ topics: [] }); });
    const { res, r } = realRes();
    await withAsyncJob("topics", handler)(req({ async: true }), res, vi.fn());
    expect(r.statusCode).toBe(202);
    const { jobId } = r.body as { jobId: string };
    expect(jobId).toMatch(/^job_/);
    await vi.waitFor(() => expect(jobManager.getJob(jobId)?.status).toBe("completed"));
  });
});
