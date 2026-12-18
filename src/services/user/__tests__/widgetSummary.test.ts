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
vi.mock("@/services/study/studyExams", () => ({ getStudyToday: vi.fn() }));
vi.mock("@/controllers/daily-task-controller", () => ({ startOfTodayLocal: () => new Date("2026-12-18T00:00:00Z") }));

import prisma from "@/config/db/prisma";
import { getStudyToday } from "@/services/study/studyExams";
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
  (getStudyToday as any).mockResolvedValue({ exam: null, session: null });
});

describe("widget summary", () => {
  it("returns the widget shape", async () => {
    const s = await getWidgetSummary({ id: "u1", email: "a@b.c" });
    expect(s).toEqual({
      streakDays: 7, todayMinutes: 13, dailyGoalMinutes: DEFAULT_DAILY_GOAL_MINUTES, xp: 1234, level: 5,
      currentCourse: { id: "c1", title: "Linear Algebra", nextLessonNumber: 2, nextLessonTitle: "Vectors" },
      exam: null, todaySession: null,
    });
    expect(p.course.findMany.mock.calls[0][0].where).toEqual({ userEmail: "a@b.c", completed: false });
  });

  it("handles a brand-new user", async () => {
    p.userProgress.findUnique.mockResolvedValue(null);
    p.quizResult.aggregate.mockResolvedValue({ _sum: { timeSpent: null } });
    p.course.findMany.mockResolvedValue([]);
    expect(await getWidgetSummary({ id: "u1", email: "a@b.c" })).toEqual({
      streakDays: 0, todayMinutes: 0, dailyGoalMinutes: DEFAULT_DAILY_GOAL_MINUTES, currentCourse: null, xp: 0, level: 1,
      exam: null, todaySession: null,
    });
  });

  it("carries the nearest exam and today's session", async () => {
    (getStudyToday as any).mockResolvedValue({
      exam: { id: "e1", subject: "Chemistry", examDate: "2026-12-30", daysLeft: 12, readiness: 62 },
      session: { minutes: 25, title: "Electrolysis", topic: "Electrolysis", done: false, goal: { type: "exam", examId: "e1" } },
    });
    const s = await getWidgetSummary({ id: "u1", email: "a@b.c" });
    expect(s.exam).toEqual({ subject: "Chemistry", daysLeft: 12, readiness: 62 });
    expect(s.todaySession).toEqual({ minutes: 25, title: "Electrolysis", done: false });
  });

  it("keeps the widgets alive when exam data fails", async () => {
    (getStudyToday as any).mockRejectedValue(new Error("mongo down"));
    const s = await getWidgetSummary({ id: "u1", email: "a@b.c" });
    expect(s.exam).toBeNull();
    expect(s.streakDays).toBe(7);
  });

  it("nextLessonFromContent returns null when all done or unparseable", () => {
    expect(nextLessonFromContent("nope")).toBeNull();
    expect(nextLessonFromContent(JSON.stringify({ course: [{ subtopics: [{ title: "a", done: true }] }] }))).toBeNull();
  });
});
