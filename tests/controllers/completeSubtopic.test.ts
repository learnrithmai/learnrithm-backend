/**
 * POST /courses/:id/subtopic/complete after extracting recordSubtopicCompletion
 * (shared with the MCP connector's complete_topic). Pins the HTTP contract
 * (404 / 403 / already completed / completed) and the outcomes.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({ course: { findUnique: vi.fn() } }));
const syncSubtopicCompletion = vi.hoisted(() => vi.fn());
const emitSubtopicCompletedEvent = vi.hoisted(() => vi.fn());

vi.mock("@/config/db/prisma", () => ({ default: prismaMock, prisma: prismaMock }));
vi.mock("@/services/course/progressSync", () => ({ syncSubtopicCompletion, parseContentSections: vi.fn(() => []) }));
vi.mock("@/services/mastery/learningEventWiring", () => ({ emitSubtopicCompletedEvent }));

import { completeSubtopic, recordSubtopicCompletion } from "@/controllers/course-controller";

const COURSE = { id: "c1", userEmail: "ada@example.com", mainTopic: "Calculus", title: "Calculus 101" };
const USER = { id: "u1", email: "ada@example.com" };

function mockRes() {
  const res: any = {};
  res.status = vi.fn(() => res);
  res.json = vi.fn(() => res);
  return res;
}

function request(body: Record<string, unknown> = { subtopic: "Limits", topics: "theory" }) {
  return { user: USER, params: { id: "c1" }, body } as any;
}

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.course.findUnique.mockResolvedValue(COURSE);
  emitSubtopicCompletedEvent.mockResolvedValue(undefined);
  // progressUpdated: false keeps assignment/certificate generation out of these tests.
  syncSubtopicCompletion.mockResolvedValue({
    completion: { id: "sc1" },
    alreadyCompleted: false,
    progressUpdated: false,
    newProgress: 0,
    isComplete: false,
  });
});

describe("POST /courses/:id/subtopic/complete", () => {
  it("404s for a missing course", async () => {
    prismaMock.course.findUnique.mockResolvedValue(null);
    const res = mockRes();
    await completeSubtopic(request(), res);
    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith({ success: false, message: "Course not found" });
    expect(syncSubtopicCompletion).not.toHaveBeenCalled();
  });

  it("403s for someone else's course", async () => {
    prismaMock.course.findUnique.mockResolvedValue({ ...COURSE, userEmail: "eve@example.com" });
    const res = mockRes();
    await completeSubtopic(request(), res);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(syncSubtopicCompletion).not.toHaveBeenCalled();
  });

  it("reports an already-completed lesson without side effects", async () => {
    syncSubtopicCompletion.mockResolvedValue({ completion: { id: "old" }, alreadyCompleted: true, progressUpdated: false, newProgress: 0, isComplete: false });
    const res = mockRes();
    await completeSubtopic(request(), res);
    expect(res.json).toHaveBeenCalledWith({ success: true, message: "Subtopic already completed", completion: { id: "old" } });
    expect(emitSubtopicCompletedEvent).not.toHaveBeenCalled();
  });

  it("completes the lesson through the shared sync and records the engagement event", async () => {
    const res = mockRes();
    await completeSubtopic(request({ subtopic: "Limits", topics: ["a", "b"] }), res);
    expect(syncSubtopicCompletion).toHaveBeenCalledWith({
      courseId: "c1",
      userEmail: "ada@example.com",
      userId: "u1",
      subtopicTitle: "Limits",
      topics: JSON.stringify(["a", "b"]),
    });
    expect(emitSubtopicCompletedEvent).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "u1", subtopic: "Limits", courseId: "c1", mainTopic: "Calculus" }),
    );
    expect(res.json).toHaveBeenCalledWith({ success: true, message: "Subtopic completed", completion: { id: "sc1" } });
  });
});

describe("recordSubtopicCompletion", () => {
  it("returns outcomes instead of HTTP responses", async () => {
    expect(await recordSubtopicCompletion({ courseId: "c1", user: USER, subtopic: "Limits" })).toEqual({
      status: "completed",
      completion: { id: "sc1" },
      progress: null,
      courseCompleted: false,
    });
    prismaMock.course.findUnique.mockResolvedValue({ ...COURSE, userEmail: "eve@example.com" });
    expect(await recordSubtopicCompletion({ courseId: "c1", user: USER, subtopic: "Limits" })).toEqual({ status: "forbidden" });
  });
});
