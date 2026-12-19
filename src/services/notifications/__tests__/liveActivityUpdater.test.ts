import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/services/notifications/apnsLiveActivity", () => ({
  isApnsConfigured: vi.fn(() => true),
  sendLiveActivityPush: vi.fn(async () => ({ ok: true })),
}));
vi.mock("@/services/notifications/liveActivityTokens", () => ({
  findTokensForJob: vi.fn(async () => [{ _id: "u1:a1", pushToken: "ab", title: "Algebra" }]),
  expireLiveActivityToken: vi.fn(async () => {}),
}));

import { onJobChanged, shouldSendUpdate, kindForJobType, __resetLiveActivityStateForTests, UPDATE_INTERVAL_MS } from "@/services/notifications/liveActivityUpdater";
import { sendLiveActivityPush, isApnsConfigured } from "@/services/notifications/apnsLiveActivity";
import { findTokensForJob, expireLiveActivityToken } from "@/services/notifications/liveActivityTokens";

const send = sendLiveActivityPush as any;
const job = (o: any = {}) => ({
  jobId: "j1", userId: "u1", type: "course-generation", status: "processing",
  progress: { step: 1, totalSteps: 5, currentStepName: "Creating your lessons (1/4)", percentage: 40 },
  createdAt: new Date(), updatedAt: new Date(), ...o,
});

beforeEach(() => { vi.clearAllMocks(); __resetLiveActivityStateForTests(); });

describe("shouldSendUpdate", () => {
  const prev = { lastSentMs: 0, lastStage: "A", lastPct: 10 };
  it("throttles", () => {
    expect(shouldSendUpdate(undefined, "A", 10, 0)).toBe(true);
    expect(shouldSendUpdate(prev, "B", 10, 1000)).toBe(false); // under min gap
    expect(shouldSendUpdate(prev, "B", 10, 3000)).toBe(true); // stage change (topic done)
    expect(shouldSendUpdate(prev, "A", 20, 5000)).toBe(false); // same stage, < 10s
    expect(shouldSendUpdate(prev, "A", 20, UPDATE_INTERVAL_MS)).toBe(true);
    expect(shouldSendUpdate(prev, "A", 10, UPDATE_INTERVAL_MS * 2)).toBe(false); // heartbeat, no change
  });
  it("maps job types", () => {
    expect(kindForJobType("course-generation")).toBe("course");
    expect(kindForJobType("quiz-generation")).toBe("quiz");
    expect(kindForJobType("topics-generation")).toBe("topics");
    expect(kindForJobType("lesson-generation")).toBeNull();
  });
});

describe("onJobChanged", () => {
  it("sends throttled updates with content-state", async () => {
    await onJobChanged(job() as any, 0);
    await onJobChanged(job({ progress: { currentStepName: "Creating your lessons (1/4)", percentage: 41 } }) as any, 4000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({ event: "update", contentState: { progress: 0.4, statusText: "Creating your lessons (1/4)", phase: "building", deepLink: "learnrithm://dashboard" } });
    await onJobChanged(job({ progress: { currentStepName: "Creating your lessons (2/4)", percentage: 50 } }) as any, 4500);
    expect(send).toHaveBeenCalledTimes(2);
    expect(findTokensForJob).toHaveBeenCalledWith("u1", "course", "j1");
  });

  it("ends on completion with courseId and expires tokens, then ignores later events", async () => {
    await onJobChanged(job({ status: "completed", result: { courseId: "c9", mainTopic: "x" }, progress: { currentStepName: "Complete", percentage: 100 } }) as any, 0);
    expect(send.mock.calls[0][0]).toMatchObject({ event: "end", contentState: { progress: 1, phase: "ready", statusText: "Your course is ready", deepLink: "learnrithm://course/detail/c9" } });
    expect(send.mock.calls[0][0].dismissalDate).toBeGreaterThan(0);
    expect(expireLiveActivityToken).toHaveBeenCalledWith("u1:a1");
    await onJobChanged(job() as any, 60_000);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("ends with phase failed on failure", async () => {
    await onJobChanged(job({ status: "failed", progress: { currentStepName: "Failed", percentage: 30 } }) as any, 0);
    expect(send.mock.calls[0][0]).toMatchObject({ event: "end", contentState: { phase: "failed", deepLink: "learnrithm://dashboard" } });
  });

  it("does nothing without APNs config or for unrelated jobs", async () => {
    (isApnsConfigured as any).mockReturnValueOnce(false);
    await onJobChanged(job() as any, 0);
    await onJobChanged(job({ jobId: "j2", type: "lesson-generation" }) as any, 0);
    expect(findTokensForJob).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});

describe("content state matches the iOS LearnrithmProgressAttributes.ContentState", () => {
  it("always carries progress, statusText, phase and deepLink (iOS drops pushes that don't decode)", async () => {
    const { progressContentState } = await import("@/services/notifications/liveActivityUpdater");
    for (const phase of ["building", "ready", "failed"] as const) {
      const cs = progressContentState(phase, 0.5, "x", "learnrithm://dashboard");
      expect(Object.keys(cs).sort()).toEqual(["deepLink", "phase", "progress", "statusText"]);
      expect(typeof cs.progress).toBe("number");
    }
  });
});
