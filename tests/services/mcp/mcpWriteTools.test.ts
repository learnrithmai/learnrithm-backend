/**
 * MCP sync tools: grading, idempotency, scopes and caps, over HTTP with real
 * OAuth. The app's shared write paths (persistSoloQuizResult,
 * recordSubtopicCompletion, applyStreakAdvanceOnActivity) are mocked here —
 * these tests pin what the tools hand them; the controllers have their own tests.
 */
import crypto from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakePrisma, type FakePrisma } from "./fakePrisma";

const state = vi.hoisted(() => ({ prisma: undefined as unknown as FakePrisma, sessionUser: { id: "", email: "" } }));
const persistSoloQuizResult = vi.hoisted(() => vi.fn());
const recordSubtopicCompletion = vi.hoisted(() => vi.fn());
const applyStreakAdvanceOnActivity = vi.hoisted(() => vi.fn());

vi.mock("@/config/db/prisma", () => {
  const proxy = new Proxy({}, { get: (_target, key) => (state.prisma as any)[key] });
  return { default: proxy, prisma: proxy };
});
vi.mock("@/middleware/auth/frontendSessionAuth", () => ({
  default: (req: any, _res: any, next: any) => {
    req.user = { ...state.sessionUser };
    next();
  },
}));
vi.mock("@/controllers/quiz-result-controller", () => ({
  persistSoloQuizResult,
  DuplicateQuizSaveError: class DuplicateQuizSaveError extends Error {},
}));
vi.mock("@/controllers/course-controller", () => ({ recordSubtopicCompletion }));
vi.mock("@/services/streakService", () => ({ applyStreakAdvanceOnActivity }));

import { buildMcpApp, callTool, connectLearner, rpc } from "./harness";
import { quizFingerprint, resolveAnswer } from "@/services/mcp/tools/write";

const ALL_WRITE = "profile:read quizzes:read quizzes:write courses:write progress:write progress:read";
const oid = () => crypto.randomBytes(12).toString("hex");

let app: ReturnType<typeof buildMcpApp>;
let learner: { id: string; email: string };

beforeEach(() => {
  vi.clearAllMocks();
  state.prisma = createFakePrisma();
  learner = state.prisma.user.seed({ email: "ada@example.com", name: "Ada", timezone: "UTC" }) as any;
  state.sessionUser = { id: learner.id, email: learner.email };
  app = buildMcpApp();
  persistSoloQuizResult.mockImplementation(async (_user: unknown, input: any) => ({
    quizResultId: oid(),
    score: input.score,
    totalQuestions: input.totalQuestions,
    accuracy: (input.score / input.totalQuestions) * 100,
    reward: { xpEarned: 40, coinsGained: 0, leveledUp: false, newLevel: 2, nextLevelThreshold: 0, breakdown: {}, balance: 40, skipped: false },
  }));
});

describe("grading helpers", () => {
  it("maps letters and loose text onto the options", () => {
    const options = ["Paris", "London", "Rome"];
    expect(resolveAnswer("b", options)).toBe("London");
    expect(resolveAnswer("(C)", options)).toBe("Rome");
    expect(resolveAnswer("  paris ", options)).toBe("Paris");
    expect(resolveAnswer("Madrid", options)).toBe("Madrid");
    expect(resolveAnswer("B", [])).toBe("B");
  });

  it("fingerprints topic + questions + answers, ignoring case and spacing", () => {
    const a = quizFingerprint("Capitals", [{ question: "Capital of France?", userAnswer: "Paris" }]);
    expect(quizFingerprint(" capitals ", [{ question: "capital of  france?", userAnswer: "paris" }])).toBe(a);
    expect(quizFingerprint("Capitals", [{ question: "Capital of France?", userAnswer: "Rome" }])).not.toBe(a);
  });
});

describe("tool list", () => {
  it("adds the four sync tools, marked as writes", async () => {
    const token = await connectLearner(app, ALL_WRITE);
    const list = await rpc(app, token, "tools/list");
    const tools = list.body.result.tools as Array<{ name: string; annotations?: { readOnlyHint?: boolean } }>;
    expect(tools).toHaveLength(18);
    for (const name of ["submit_quiz_answers", "complete_topic", "log_study_session", "check_in_streak"]) {
      expect(tools.find((tool) => tool.name === name)?.annotations?.readOnlyHint).toBe(false);
    }
  });
});

describe("submit_quiz_answers", () => {
  it("grades in Learnrithm, trusting the bank's answer over the chatbot's, and saves through the app's quiz path", async () => {
    const bank = state.prisma.quizQuestion.seed({
      question: "2 + 2?",
      options: ["3", "4", "5"],
      correctAnswer: "4",
      explanation: "Two plus two is four.",
      difficulty: "easy",
      topic: "Arithmetic",
    });
    const token = await connectLearner(app, ALL_WRITE);
    const result = await callTool(app, token, "submit_quiz_answers", {
      topic: "Arithmetic",
      timeSpentSeconds: 90,
      questions: [
        // The chatbot claims "5" is right; the bank says "4" — the bank wins.
        { questionId: bank.id, question: "2 + 2?", correctAnswer: "5", learnerAnswer: "C" },
        { question: "Capital of Italy?", options: ["Paris", "Rome"], correctAnswer: "Rome", learnerAnswer: "b" },
      ],
    });

    expect(result.isError).toBeFalsy();
    expect(persistSoloQuizResult).toHaveBeenCalledTimes(1);
    const [user, input, options] = persistSoloQuizResult.mock.calls[0];
    expect(user).toEqual({ id: learner.id, email: learner.email });
    expect(input).toMatchObject({ topic: "Arithmetic", score: 1, totalQuestions: 2, timeSpent: 90 });
    expect(input.questions[0]).toMatchObject({ id: bank.id, correctAnswer: "4", userAnswer: "5", isCorrect: false, sourceModel: "mcp:claude" });
    expect(input.questions[1]).toMatchObject({ correctAnswer: "Rome", userAnswer: "Rome", isCorrect: true });
    expect(options).toEqual({ activityMetadata: { source: "mcp", client: "claude" } });
    expect(result.structuredContent).toMatchObject({ saved: true, score: 1, totalQuestions: 2, accuracyPercent: 50, xpEarned: 40 });
    expect(result.structuredContent.missed).toEqual([
      expect.objectContaining({ question: "2 + 2?", learnerAnswer: "5", correctAnswer: "4" }),
    ]);
  });

  it("recognises a replayed quiz and doesn't save it twice", async () => {
    const token = await connectLearner(app, ALL_WRITE);
    const args = {
      topic: "Capitals",
      questions: [{ question: "Capital of France?", options: ["Paris", "Rome"], correctAnswer: "Paris", learnerAnswer: "a" }],
    };
    await callTool(app, token, "submit_quiz_answers", args);
    const saved = persistSoloQuizResult.mock.calls[0][1];
    state.prisma.quizResult.seed({ userId: learner.id, topic: "Capitals", score: 1, totalQuestions: 1, accuracy: 100, questions: saved.questions });

    const replay = await callTool(app, token, "submit_quiz_answers", args);
    expect(replay.structuredContent).toMatchObject({ saved: false, alreadySaved: true, score: 1 });
    expect(persistSoloQuizResult).toHaveBeenCalledTimes(1);
  });

  it("needs a correct answer for questions that aren't Learnrithm's", async () => {
    const token = await connectLearner(app, ALL_WRITE);
    const result = await callTool(app, token, "submit_quiz_answers", {
      topic: "Capitals",
      questions: [{ question: "Capital of Peru?", learnerAnswer: "Lima" }],
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("correctAnswer");
    expect(persistSoloQuizResult).not.toHaveBeenCalled();
  });

  it("needs the quizzes:write permission", async () => {
    const token = await connectLearner(app, "quizzes:read");
    const result = await callTool(app, token, "submit_quiz_answers", {
      topic: "Capitals",
      questions: [{ question: "Capital of France?", correctAnswer: "Paris", learnerAnswer: "Paris" }],
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('"quizzes:write"');
  });
});

describe("complete_topic", () => {
  it("completes the lesson through the app's completion path and returns the next one", async () => {
    const course = state.prisma.course.seed({ userEmail: learner.email, title: "Calculus" });
    const first = state.prisma.topic.seed({ courseId: course.id, title: "Limits", theory: "<p>…</p>", moduleIndex: 0, lessonIndex: 0, lessonCompleted: false, quizRequired: true });
    state.prisma.topic.seed({ courseId: course.id, title: "Derivatives", moduleIndex: 0, lessonIndex: 1, lessonCompleted: false, quizRequired: false });
    recordSubtopicCompletion.mockImplementation(async () => {
      first.lessonCompleted = true;
      return { status: "completed", completion: {}, progress: 50, courseCompleted: false };
    });

    const token = await connectLearner(app, ALL_WRITE);
    const result = await callTool(app, token, "complete_topic", { topicId: first.id });

    expect(recordSubtopicCompletion).toHaveBeenCalledWith({
      courseId: course.id,
      user: { id: learner.id, email: learner.email, name: "Ada" },
      subtopic: "Limits",
      topics: "<p>…</p>",
    });
    expect(result.structuredContent).toMatchObject({
      completed: true,
      alreadyCompleted: false,
      quizRequired: true,
      lessons: { total: 2, completed: 1 },
      nextLesson: { title: "Derivatives", module: 1, lesson: 2 },
    });
    expect(result.structuredContent.viewUrl).toContain("lesson=0-1");
  });

  it("refuses a lesson from someone else's course", async () => {
    const topic = state.prisma.topic.seed({ courseId: oid(), title: "Secret", moduleIndex: 0, lessonIndex: 0 });
    recordSubtopicCompletion.mockResolvedValue({ status: "forbidden" });
    const token = await connectLearner(app, ALL_WRITE);
    const result = await callTool(app, token, "complete_topic", { topicId: topic.id });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("No lesson with that id");
  });
});

describe("log_study_session", () => {
  it("adds the minutes once, even when the call is retried", async () => {
    state.prisma.userProgress.seed({ userId: learner.id, totalStudyTime: BigInt(600) });
    const token = await connectLearner(app, ALL_WRITE);

    const first = await callTool(app, token, "log_study_session", { minutes: 25, topic: "Limits", sessionId: "s-1" });
    expect(first.structuredContent).toMatchObject({ saved: true, minutes: 25, totalLoggedStudyMinutes: 35 });
    expect(state.prisma.userActivityEvent.rows).toHaveLength(1);
    expect(state.prisma.userActivityEvent.rows[0]).toMatchObject({
      eventType: "LEARNING_SESSION_COMPLETED",
      metadata: { source: "mcp", client: "claude", minutes: 25, topic: "Limits" },
    });

    const retry = await callTool(app, token, "log_study_session", { minutes: 25, topic: "Limits", sessionId: "s-1" });
    expect(retry.structuredContent).toMatchObject({ saved: false, alreadySaved: true });
    expect(state.prisma.userProgress.rows[0].totalStudyTime).toBe(BigInt(600 + 25 * 60));
  });

  it("creates the progress row for a learner who has none", async () => {
    const token = await connectLearner(app, ALL_WRITE);
    const result = await callTool(app, token, "log_study_session", { minutes: 10 });
    expect(result.structuredContent).toMatchObject({ saved: true, totalLoggedStudyMinutes: 10 });
  });
});

describe("check_in_streak", () => {
  it("won't check in before anything was studied today", async () => {
    const token = await connectLearner(app, ALL_WRITE);
    const result = await callTool(app, token, "check_in_streak");
    expect(result.structuredContent).toMatchObject({ checkedIn: false });
    expect(applyStreakAdvanceOnActivity).not.toHaveBeenCalled();
  });

  it("advances the streak through the shared streak service once there is study today", async () => {
    state.prisma.userActivityEvent.seed({ userId: learner.id, eventType: "QUIZ_COMPLETED", occurredAt: new Date() });
    state.prisma.userProgress.seed({ userId: learner.id, currentStreak: BigInt(5), maxStreak: BigInt(9), streakFreezeCount: 1 });
    applyStreakAdvanceOnActivity.mockResolvedValue({
      changed: true,
      result: { extended: true, broke: false, freezePreserved: false, isMilestone: false },
    });
    const token = await connectLearner(app, ALL_WRITE);
    const result = await callTool(app, token, "check_in_streak");
    expect(applyStreakAdvanceOnActivity).toHaveBeenCalledWith(learner.id);
    expect(result.structuredContent).toMatchObject({
      checkedIn: true,
      streakExtended: true,
      alreadyCountedToday: false,
      currentStreakDays: 5,
      longestStreakDays: 9,
      freezesLeft: 1,
    });
  });
});
