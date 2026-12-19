/**
 * POST /quiz/save-result after extracting persistSoloQuizResult (shared with
 * the MCP connector). Pins the handler's HTTP contract — response shape,
 * score clamp, 409 on a quick duplicate — and that the extracted path does
 * the same writes. Side-effect services are stubbed; XP/streak maths are real.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const tx = vi.hoisted(() => ({
  quizResult: { create: vi.fn() },
  quizAnalysis: { create: vi.fn() },
  xpEvent: { findFirst: vi.fn(), create: vi.fn() },
  quizReward: { findUnique: vi.fn(), create: vi.fn() },
  userProgress: { upsert: vi.fn(), update: vi.fn() },
}));
const prismaMock = vi.hoisted(() => ({
  user: { findUnique: vi.fn() },
  quizResult: { findFirst: vi.fn() },
  $transaction: vi.fn(),
}));
const recordEvent = vi.hoisted(() => vi.fn());

vi.mock("@/config/db/prisma", () => ({ default: prismaMock, prisma: prismaMock }));
vi.mock("@/services/activityService", () => ({ recordEvent }));
vi.mock("@/services/oneSignalService", () => ({ notifyQuizGenerated: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/services/mastery/learningEventWiring", () => ({ emitQuizEvidence: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/services/expoNotificationService", () => ({
  sendXpNotification: vi.fn().mockResolvedValue(undefined),
  sendStreakExtendedNotification: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/controllers/daily-task-controller", () => ({ applyDailyTask: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/services/course/courseGenerationService", () => ({ runCourseGeneration: vi.fn() }));
vi.mock("@/services/jobs/jobManager", () => ({ default: {} }));

import { DuplicateQuizSaveError, getQuizResult, persistSoloQuizResult, saveQuizResult } from "@/controllers/quiz-result-controller";

function mockRes() {
  const res: any = {};
  res.status = vi.fn(() => res);
  res.json = vi.fn(() => res);
  return res;
}

let topicSeq = 0;
function body(overrides: Record<string, unknown> = {}) {
  return {
    topic: `Fractions ${++topicSeq}`, // unique per test: the 10s dedup map is module-level
    score: 3,
    totalQuestions: 4,
    timeSpent: 120,
    questions: [
      { id: 1, question: "1/2 + 1/2?", correctAnswer: "1", userAnswer: "1" },
      { id: 2, question: "1/4 + 1/4?", correctAnswer: "1/2", userAnswer: "1/2" },
      { id: 3, question: "1/3 + 1/3?", correctAnswer: "2/3", userAnswer: "2/3" },
      { id: 4, question: "1/5 + 1/5?", correctAnswer: "2/5", userAnswer: "1/5" },
    ],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.user.findUnique.mockResolvedValue({ timezone: "UTC" });
  prismaMock.$transaction.mockImplementation(async (fn: (client: typeof tx) => unknown) => fn(tx));
  tx.quizResult.create.mockImplementation(async ({ data }: any) => ({ id: "qr1", ...data }));
  tx.xpEvent.findFirst.mockResolvedValue(null);
  tx.userProgress.upsert.mockResolvedValue({
    currentXp: BigInt(0),
    currentStreak: BigInt(0),
    maxStreak: BigInt(0),
    totalQuizzesTaken: BigInt(0),
    totalQuestionsAnswered: BigInt(0),
    totalCorrectAnswers: BigInt(0),
    lastActive: null,
    streakFreezeCount: 0,
  });
  tx.userProgress.update.mockResolvedValue({});
  tx.xpEvent.create.mockResolvedValue({});
  tx.quizReward.create.mockResolvedValue({});
  recordEvent.mockResolvedValue(undefined);
});

describe("POST /quiz/save-result", () => {
  it("saves and responds with the same shape as before", async () => {
    const req: any = { user: { id: "u1", email: "u1@example.com" }, body: body() };
    const res = mockRes();
    await saveQuizResult(req, res);

    expect(res.status).not.toHaveBeenCalled();
    const payload = res.json.mock.calls[0][0];
    expect(payload).toMatchObject({
      success: true,
      message: "Saved",
      quizResult: { id: "qr1", score: 3, total: 4, accuracy: 75 },
    });
    for (const key of ["xpEarned", "coinsGained", "leveledUp", "newLevel", "nextLevelThreshold", "breakdown", "balance"]) {
      expect(payload).toHaveProperty(key);
    }
    expect(payload.xpEarned).toBeGreaterThan(0);
    expect(tx.quizResult.create.mock.calls[0][0].data).toMatchObject({ userId: "u1", score: 3, totalQuestions: 4, accuracy: 75 });
    expect(tx.xpEvent.create.mock.calls[0][0].data).toMatchObject({ source: "quiz", sourceId: "qr1" });
  });

  it("answers 409 when the same result is saved again within the window", async () => {
    const same = body();
    await saveQuizResult({ user: { id: "u2", email: "u2@example.com" }, body: same } as any, mockRes());
    const res = mockRes();
    await saveQuizResult({ user: { id: "u2", email: "u2@example.com" }, body: same } as any, res);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({ error: "Result already saved recently" });
  });

  it("ignores a claimed score: the score is counted from the answers sent", async () => {
    const res = mockRes();
    await saveQuizResult({ user: { id: "u3", email: "u3@example.com" }, body: body({ score: 99 }) } as any, res);
    expect(res.json.mock.calls[0][0].quizResult).toMatchObject({ score: 3, total: 4, accuracy: 75 });
  });

  it("answers 400 when totalQuestions does not match the questions sent", async () => {
    const res = mockRes();
    await saveQuizResult({ user: { id: "u4", email: "u4@example.com" }, body: body({ totalQuestions: 100 }) } as any, res);
    expect(res.status).toHaveBeenCalledWith(400);
  });
});

describe("persistSoloQuizResult", () => {
  it("tags the activity event with caller metadata and throws on duplicates", async () => {
    const input = body() as any;
    const outcome = await persistSoloQuizResult({ id: "u4", email: "u4@example.com" }, input, {
      activityMetadata: { source: "mcp", client: "claude" },
    });
    expect(outcome).toMatchObject({ quizResultId: "qr1", score: 3, totalQuestions: 4, accuracy: 75 });
    await vi.waitFor(() => expect(recordEvent).toHaveBeenCalled());
    expect(recordEvent.mock.calls[0][0].metadata).toMatchObject({ source: "mcp", client: "claude", score: 3 });
    expect(input.score).toBe(3); // caller's object isn't mutated

    await expect(persistSoloQuizResult({ id: "u4", email: "u4@example.com" }, input)).rejects.toBeInstanceOf(DuplicateQuizSaveError);
  });
});

describe("GET /quiz/results/:id", () => {
  const id = "0123456789abcdef01234567";

  it("rejects a malformed id without querying", async () => {
    const res = mockRes();
    await getQuizResult({ user: { id: "u1", email: "u1@example.com" }, params: { id: "../x" } } as any, res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(prismaMock.quizResult.findFirst).not.toHaveBeenCalled();
  });

  it("only finds the learner's own result", async () => {
    prismaMock.quizResult.findFirst.mockResolvedValue(null);
    const res = mockRes();
    await getQuizResult({ user: { id: "u1", email: "u1@example.com" }, params: { id } } as any, res);
    expect(prismaMock.quizResult.findFirst).toHaveBeenCalledWith({
      where: { id, userId: "u1" },
      include: { analysis: true, reward: true },
    });
    expect(res.status).toHaveBeenCalledWith(404);
  });

  it("returns the result with its analysis", async () => {
    prismaMock.quizResult.findFirst.mockResolvedValue({ id, topic: "Fractions", analysis: { bestTopics: ["Adding"] } });
    const res = mockRes();
    await getQuizResult({ user: { id: "u1", email: "u1@example.com" }, params: { id } } as any, res);
    expect(res.json).toHaveBeenCalledWith({ success: true, quizResult: { id, topic: "Fractions", analysis: { bestTopics: ["Adding"] } } });
  });
});
