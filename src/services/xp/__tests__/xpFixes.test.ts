/**
 * Unit tests for the fixes from the production XP API test (B1–B6, c–f).
 * The same behaviour is exercised end to end in
 * src/routes/__tests__/xpEconomy.e2e.test.ts (sections 7–10).
 */
import { describe, expect, it, vi } from "vitest";
import { ZodError, z } from "zod";

vi.mock("@/config/db/prisma", () => ({ default: { $transaction: vi.fn(), user: { findMany: vi.fn() } } }));
vi.mock("@/utils/chalkLogger", () => { const l = { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn(), warning: vi.fn(), success: vi.fn(), log: vi.fn() }; return { default: l, logger: l }; });

import prisma from "@/config/db/prisma";
import { XP_ECONOMY, XP_SOURCES } from "@/config/xpEconomy";
import { computeAward } from "@/services/xp/xpMath";
import { QuizInputError, questionCorrectness, quizContentHash, reconcileSoloQuiz } from "@/services/xp/quizSaveGuard";
import {
  __setExcludedEmailPatternsForTests,
  DEFAULT_EXCLUDED_EMAIL_PATTERNS,
  excludedUserIds,
  isExcludedEmail,
} from "@/services/xp/leaderboardExclusion";
import { AWARD_TX_DEFAULTS, runAwardTransaction } from "@/services/xp/awardXp";
import { errorHandler } from "@/middleware/errorHandler";

const q = (ok: boolean, extra: Record<string, unknown> = {}) => ({ question: "Q?", correctAnswer: "A", userAnswer: ok ? "A" : "B", ...extra });

describe("B1: award transactions get a long window", () => {
  it("runAwardTransaction passes 30s / 15s unless the caller asks otherwise", async () => {
    const tx = prisma.$transaction as unknown as ReturnType<typeof vi.fn>;
    tx.mockImplementation(async (fn: (t: unknown) => unknown) => fn({}));
    await runAwardTransaction(async () => 1);
    expect(tx.mock.calls[0][1]).toEqual({ timeout: 30_000, maxWait: 15_000 });
    await runAwardTransaction(async () => 1, { timeout: 60_000 });
    expect(tx.mock.calls[1][1]).toEqual({ timeout: 60_000, maxWait: 15_000 });
    expect(AWARD_TX_DEFAULTS.timeout).toBeGreaterThan(5_000);
  });
});

describe("B2: solo quiz score comes from the questions", () => {
  it("rejects a total that does not match the questions sent, and more than the max", () => {
    expect(() => reconcileSoloQuiz({ score: 100, totalQuestions: 100, questions: [q(true)] })).toThrow(QuizInputError);
    const many = Array.from({ length: XP_ECONOMY.maxQuizQuestions + 1 }, () => q(true));
    expect(() => reconcileSoloQuiz({ score: many.length, totalQuestions: many.length, questions: many })).toThrow(/at most/);
  });

  it("counts the score from the answers; the client score fills in only unknown questions", () => {
    expect(reconcileSoloQuiz({ score: 3, totalQuestions: 3, questions: [q(true), q(false), q(false)] })).toEqual({ score: 1, totalQuestions: 3 });
    expect(reconcileSoloQuiz({ score: 0, totalQuestions: 2, questions: [q(true), q(true)] })).toEqual({ score: 2, totalQuestions: 2 });
    // One unknown (no answers at all): the client may claim at most right + unknown.
    expect(reconcileSoloQuiz({ score: 9, totalQuestions: 2, questions: [q(true), { question: "x" }] })).toEqual({ score: 2, totalQuestions: 2 });
    expect(reconcileSoloQuiz({ score: 1, totalQuestions: 2, questions: [q(true), { question: "x" }] })).toEqual({ score: 1, totalQuestions: 2 });
  });

  it("compares answers before trusting a client isCorrect, case- and space-insensitively", () => {
    expect(questionCorrectness([q(false, { isCorrect: true }), { correctAnswer: " Paris ", userAnswer: "paris" }, { isCorrect: true }, {}])).toEqual([false, true, true, null]);
    expect(questionCorrectness([{ correctAnswer: "A", userAnswer: null, selectedAnswer: null }])).toEqual([false]);
  });
});

describe("B6a: content hash for the durable duplicate guard", () => {
  it("is the same for the same quiz and differs when an answer changes", () => {
    const a = quizContentHash("Topic", [q(true), q(false)]);
    expect(quizContentHash(" topic ", [q(true), q(false)])).toBe(a);
    expect(quizContentHash("Topic", [q(true), q(true)])).not.toBe(a);
    expect(quizContentHash("Other", [q(true), q(false)])).not.toBe(a);
  });
});

describe("B6b: soft-capped flat awards", () => {
  it("live-quiz join is flat but soft-capped", () => {
    expect(XP_SOURCES.live_quiz_join).toMatchObject({ flat: true, softCapped: true });
    expect(XP_ECONOMY.liveQuizJoinPerDay).toBeGreaterThan(0);
  });

  it("a soft-capped flat award gets no multipliers, is reduced past the cap and counts toward it", () => {
    const fresh = computeAward({ baseXp: 25, flat: true, softCapped: true, streakDays: 10, rawEarnedToday: 0, totalXpBefore: 0 });
    expect(fresh.xp).toBe(25);
    expect(fresh.rawForCap).toBe(25);
    const late = computeAward({ baseXp: 25, flat: true, softCapped: true, rawEarnedToday: 5_000, totalXpBefore: 0 });
    expect(late.xp).toBeLessThan(25);
    expect(late.breakdown.softCapReduction).toBeGreaterThan(0);
    // Plain flat awards are unchanged.
    const plain = computeAward({ baseXp: 25, flat: true, rawEarnedToday: 5_000, totalXpBefore: 0 });
    expect(plain.xp).toBe(25);
    expect(plain.rawForCap).toBe(0);
  });
});

describe("B5: zod errors are 400", () => {
  it("the error handler answers a ZodError with 400 and the fields at fault", () => {
    let err: ZodError | null = null;
    try {
      z.object({ score: z.number().int().min(0) }).parse({ score: -1 });
    } catch (e) {
      err = e as ZodError;
    }
    const res = { headersSent: false, locals: {} as Record<string, unknown>, status: vi.fn(), json: vi.fn(), send: vi.fn() };
    res.status.mockReturnValue(res);
    errorHandler(err as never, {} as never, res as never, vi.fn());
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0]).toMatchObject({ code: "VALIDATION_ERROR", details: [{ path: "score" }] });
  });
});

describe("(f) excluded test accounts", () => {
  it("default patterns hide qa.e2e.* and qa.xp.* only", () => {
    expect(DEFAULT_EXCLUDED_EMAIL_PATTERNS).toEqual(["^qa\\.(e2e|xp)\\."]);
    expect(isExcludedEmail("qa.xp.1797642403.1@learnrithm.com")).toBe(true);
    expect(isExcludedEmail("QA.E2E.1797554748081@learnrithm.com")).toBe(true);
    expect(isExcludedEmail("founder@learnrithm.com")).toBe(false);
    expect(isExcludedEmail("qa.lead@learnrithm.com")).toBe(false);
    expect(isExcludedEmail("aqa.xp.1@x.com")).toBe(false);
    expect(isExcludedEmail(null)).toBe(false);
  });

  it("looks users up once and fails open", async () => {
    __setExcludedEmailPatternsForTests(null);
    const findMany = prisma.user.findMany as unknown as ReturnType<typeof vi.fn>;
    const a = "a".repeat(24);
    const b = "b".repeat(24);
    findMany.mockResolvedValueOnce([{ id: a, email: "qa.xp.1@learnrithm.com" }, { id: b, email: "real@x.com" }]);
    expect([...(await excludedUserIds([a, b]))]).toEqual([a]);
    expect([...(await excludedUserIds([a, b]))]).toEqual([a]);
    expect(findMany).toHaveBeenCalledTimes(1);
    findMany.mockRejectedValueOnce(new Error("down"));
    expect((await excludedUserIds(["c".repeat(24)])).size).toBe(0);
  });
});
