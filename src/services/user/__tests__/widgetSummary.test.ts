import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/config/db/prisma", () => ({
  __esModule: true,
  default: {
    user: { findUnique: vi.fn() },
    userProgress: { findUnique: vi.fn() },
    quizResult: { aggregate: vi.fn() },
    course: { findMany: vi.fn() },
  },
}));
vi.mock("@/controllers/daily-task-controller", () => ({ startOfTodayLocal: () => new Date("2026-12-18T00:00:00Z") }));

import prisma from "@/config/db/prisma";
import { getWidgetSummary, nextLessonFromContent, DEFAULT_DAILY_GOAL_MINUTES } from "@/services/user/widgetSummary";

const p = prisma as any;
const content = JSON.stringify({ course: [
  { title: "M1", subtopics: [{ title: "Intro", done: true }, { title: "Vectors", done: false }] },
] });

beforeEach(() => {
  vi.clearAllMocks();
  p.user.findUnique.mockResolvedValue({ timezone: "Africa/Lagos" });
  p.userProgress.findUnique.mockResolvedValue({ currentStreak: BigInt(7), currentXp: BigInt(1234), currentLevel: BigInt(5) });
  p.quizResult.aggregate.mockResolvedValue({ _sum: { timeSpent: BigInt(750) } });
  p.course.findMany.mockResolvedValue([{ id: "c1", title: "Linear Algebra", mainTopic: "la", content }]);
});

describe("widget summary", () => {
  it("returns the widget shape", async () => {
    const s = await getWidgetSummary({ id: "u1", email: "a@b.c" });
    expect(s).toEqual({
      streakDays: 7, todayMinutes: 13, dailyGoalMinutes: DEFAULT_DAILY_GOAL_MINUTES, xp: 1234, level: 5,
      currentCourse: { id: "c1", title: "Linear Algebra", nextLessonNumber: 2, nextLessonTitle: "Vectors" },
    });
    expect(p.course.findMany.mock.calls[0][0].where).toEqual({ userEmail: "a@b.c", completed: false });
  });

  it("handles a brand-new user", async () => {
    p.userProgress.findUnique.mockResolvedValue(null);
    p.quizResult.aggregate.mockResolvedValue({ _sum: { timeSpent: null } });
    p.course.findMany.mockResolvedValue([]);
    expect(await getWidgetSummary({ id: "u1", email: "a@b.c" })).toEqual({
      streakDays: 0, todayMinutes: 0, dailyGoalMinutes: DEFAULT_DAILY_GOAL_MINUTES, currentCourse: null, xp: 0, level: 1,
    });
  });

  it("nextLessonFromContent returns null when all done or unparseable", () => {
    expect(nextLessonFromContent("nope")).toBeNull();
    expect(nextLessonFromContent(JSON.stringify({ course: [{ subtopics: [{ title: "a", done: true }] }] }))).toBeNull();
  });
});
