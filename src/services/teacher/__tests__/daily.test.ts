import { describe, it, expect, vi, beforeEach } from "vitest";

const m = vi.hoisted(() => ({
  getStudyToday: vi.fn(),
  recentResults: vi.fn(),
  getWeakConcepts: vi.fn(),
  getPrefs: vi.fn(),
  applyStreak: vi.fn(),
  findFirst: vi.fn(),
  create: vi.fn(),
  upsert: vi.fn(),
}));
vi.mock("@/services/study/studyExams", async () => ({
  getStudyToday: m.getStudyToday,
  recentResults: m.recentResults,
  weakTopicsFromResults: (rows: { topic: string; questions: { isCorrect: boolean }[] }[]) =>
    rows.map((r) => ({ topic: r.topic, missed: r.questions.filter((q) => !q.isCorrect).length, total: r.questions.length })),
}));
vi.mock("@/services/mastery/conceptMasteryService", () => ({ getWeakConcepts: m.getWeakConcepts }));
vi.mock("../teacherStore", () => ({ getPrefs: m.getPrefs }));
vi.mock("@/services/streakService", () => ({ applyStreakAdvanceOnActivity: m.applyStreak }));
vi.mock("@/config/db/prisma", () => ({
  __esModule: true,
  default: { userActivityEvent: { findFirst: m.findFirst, create: m.create }, userProgress: { upsert: m.upsert } },
}));

import { completeDailyClass, dailyMaterial, localDate, pickDailyTopic } from "../daily";

beforeEach(() => {
  Object.values(m).forEach((f) => f.mockReset());
  m.getStudyToday.mockResolvedValue({ exam: null, session: null });
  m.getWeakConcepts.mockResolvedValue([]);
  m.recentResults.mockResolvedValue([]);
  m.getPrefs.mockResolvedValue(null);
});

describe("pickDailyTopic", () => {
  it("prefers today's study-plan session", async () => {
    m.getStudyToday.mockResolvedValue({ exam: { subject: "Chemistry" }, session: { topic: "Moles", done: false } });
    m.getWeakConcepts.mockResolvedValue([{ topic: "Indices", subject: "Maths" }]);
    expect(await pickDailyTopic("u")).toMatchObject({ topic: "Moles", source: "plan" });
  });

  it("then the weakest concept, then the most-missed quiz topic", async () => {
    m.getWeakConcepts.mockResolvedValue([{ topic: "Indices", subject: "Maths" }]);
    expect(await pickDailyTopic("u")).toMatchObject({ topic: "Indices", subject: "Maths", source: "mastery" });
    m.getWeakConcepts.mockResolvedValue([]);
    m.recentResults.mockResolvedValue([
      { topic: "Cells", questions: [{ isCorrect: true }, { isCorrect: false }] },
      { topic: "Forces", questions: [{ isCorrect: false }, { isCorrect: false }] },
    ]);
    expect(await pickDailyTopic("u")).toMatchObject({ topic: "Forces", source: "quizzes" });
  });

  it("falls back to the exam, then asks the student", async () => {
    m.getPrefs.mockResolvedValue({ examName: "WAEC WASSCE", subjectName: "Physics" });
    expect(await pickDailyTopic("u")).toMatchObject({ topic: null, subject: "Physics", source: "exam" });
    m.getPrefs.mockResolvedValue(null);
    const open = await pickDailyTopic("u");
    expect(open.source).toBe("open");
    expect(dailyMaterial(open)).toMatch(/ask the student/);
  });
});

describe("completeDailyClass", () => {
  const user = { id: "u", email: "a@b.c", timezone: "Africa/Lagos" };

  it("does not count a class shorter than 5 minutes", async () => {
    expect(await completeDailyClass(user, { sessionId: "s", usedSeconds: 120, topic: "x" })).toEqual({ counted: false, streak: null });
    expect(m.create).not.toHaveBeenCalled();
  });

  it("counts once per local day: study time, event and streak", async () => {
    m.findFirst.mockResolvedValue(null);
    m.applyStreak.mockResolvedValue({ result: { newStreak: 4 }, changed: true });
    const now = new Date("2026-12-26T23:30:00Z"); // already the 27th in Lagos
    expect(await completeDailyClass(user, { sessionId: "s", usedSeconds: 900, topic: "Moles" }, now)).toEqual({ counted: true, streak: 4 });
    expect(m.create.mock.calls[0][0].data.entityId).toBe("teacher-daily:2026-12-27");
    expect(m.upsert.mock.calls[0][0].update.totalStudyTime.increment).toBe(BigInt(900));
    m.findFirst.mockResolvedValue({ id: "e" });
    expect(await completeDailyClass(user, { sessionId: "s2", usedSeconds: 900, topic: "Moles" }, now)).toEqual({ counted: false, streak: null });
  });

  it("uses the student's time zone for the day", () => {
    expect(localDate(new Date("2026-12-26T23:30:00Z"), "Africa/Lagos")).toBe("2026-12-27");
    expect(localDate(new Date("2026-12-26T23:30:00Z"), "bogus/zone")).toBe("2026-12-26");
  });
});
