/**
 * Jerry's Path — buildDossier tests (TDD, Stream J2).
 *
 * Pure data assembly: every Prisma delegate is mocked; no DB, no AI.
 * ./pathCourse is Stream J1's module (in-flight while this stream runs) — it is
 * mocked here against the PINNED signature
 * `getPathCourse(userId): Promise<{ courseId: string; content: string } | null>`
 * so this suite stays green before, during and after J1's landing.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("@/config/db/prisma", () => ({
  __esModule: true,
  default: {
    user: { findUnique: vi.fn() },
    agentDecisionLog: { findFirst: vi.fn() },
    quizResult: { findMany: vi.fn() },
    tutorSessionSummary: { findMany: vi.fn() },
    userActivityEvent: { findMany: vi.fn() },
    userProgress: { findUnique: vi.fn() },
    agentPathCourse: { findUnique: vi.fn() },
    userOnboardingContext: { findUnique: vi.fn() },
    course: { findMany: vi.fn(), findUnique: vi.fn() },
  },
}));
vi.mock("@/utils/chalkLogger", () => ({
  __esModule: true,
  default: { info: vi.fn(), success: vi.fn(), warn: vi.fn(), warning: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../pathCourse", () => ({ getPathCourse: vi.fn() }));

import prisma from "@/config/db/prisma";
import logger from "@/utils/chalkLogger";
import { getPathCourse } from "../pathCourse";
import { buildDossier, shapePathOutline } from "../dossier";

const NOW = new Date("2026-10-09T12:00:00Z");
const d = (s: string) => new Date(s);

const USER = {
  id: "u1",
  name: "Ada",
  email: "ada@x.com",
  country: "NG",
  lastLogin: d("2026-10-01T09:00:00Z"),
  createdAt: d("2026-09-01T09:00:00Z"),
};

// 11 failed concepts — proves the 10-per-quiz cap
const ELEVEN_FAILED = Array.from({ length: 11 }, (_, i) => ({
  id: `f${i}`,
  question: `Question ${i + 1}: what is ${i + 1}0% of ₦600?`,
  userAnswer: i === 0 ? "₦60" : null,
  correctAnswer: i === 0 ? "₦120" : null,
  explanation: `Because ${(i + 1) * 60}.`,
}));

const QUIZ_ROW = {
  id: "q1",
  courseId: "c9",
  topic: "Percentages",
  score: 7n,
  totalQuestions: 10n,
  createdAt: d("2026-10-08T10:00:00Z"),
  failedConcepts: ELEVEN_FAILED,
};

const PATH_CONTENT = JSON.stringify({
  title: "Percentages Bootcamp",
  sections: [
    { title: "Foundations", subtopics: [{ title: "What % means" }, { title: "Converting" }] },
    { title: "Exam drills", subtopics: [{ title: "Word problems" }] },
  ],
});

const setDefault = (mock: unknown, value: unknown) => (mock as ReturnType<typeof vi.fn>).mockResolvedValue(value);

beforeEach(() => {
  vi.clearAllMocks();
  vi.setSystemTime(NOW);
  setDefault(prisma.user.findUnique, USER);
  setDefault(prisma.agentDecisionLog.findFirst, null);
  setDefault(prisma.quizResult.findMany, []);
  setDefault(prisma.tutorSessionSummary.findMany, []);
  setDefault(prisma.userActivityEvent.findMany, []);
  setDefault(prisma.userProgress.findUnique, null);
  setDefault(prisma.agentPathCourse.findUnique, null);
  setDefault(prisma.userOnboardingContext.findUnique, null);
  setDefault(prisma.course.findMany, []);
  setDefault(getPathCourse, null);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("buildDossier", () => {
  it("assembles the full dossier for an existing student", async () => {
    setDefault(prisma.agentDecisionLog.findFirst, {
      weekOf: d("2026-10-02T00:00:00Z"),
      diagnosis: "Slipping on percentages",
      planJson: { actions: [{ type: "add_lesson" }] },
      outcomeNote: "streak held",
    });
    setDefault(prisma.quizResult.findMany, [QUIZ_ROW, { ...QUIZ_ROW, id: "q2", topic: "Fractions", failedConcepts: [] }]);
    setDefault(prisma.tutorSessionSummary.findMany, [
      { courseId: "c9", lessonId: "l2", summary: "Taught converting %; still weak on word problems.", createdAt: d("2026-10-07T15:00:00Z") },
    ]);
    setDefault(prisma.userActivityEvent.findMany, [
      { occurredAt: d("2026-10-06T08:00:00Z") },
      { occurredAt: d("2026-10-06T20:00:00Z") }, // same UTC day — dedupes
      { occurredAt: d("2026-10-07T09:00:00Z") },
    ]);
    setDefault(prisma.userProgress.findUnique, { currentStreak: 5n, lastActive: d("2026-10-07T00:00:00Z") });
    setDefault(prisma.course.findMany, [
      { mainTopic: "Algebra", metadata: { educationLevel: "SS3", curriculum: "WAEC" } },
      { mainTopic: "Percentages", metadata: null },
      { mainTopic: "Algebra", metadata: { educationLevel: null, curriculum: null } }, // dup topic; no metadata contribution
      { mainTopic: "Trigonometry", metadata: null },
      { mainTopic: "Geometry", metadata: null },
      { mainTopic: "Biology", metadata: null }, // 6th unique — cut by the top-5 cap
    ]);
    setDefault(prisma.agentPathCourse.findUnique, { examDate: d("2026-11-01T00:00:00Z"), courseId: "c9" });
    setDefault(prisma.course.findUnique, { mainTopic: "Percentages Bootcamp" }); // subject anchor
    // pathCourse.ts as landed by J1 returns content ALREADY PARSED (content: unknown)
    setDefault(getPathCourse, { courseId: "c9", content: JSON.parse(PATH_CONTENT) });

    const dossier = await buildDossier("u1");

    expect(dossier.lastWeekSnapshot).toEqual({
      diagnosis: "Slipping on percentages",
      planSummary: JSON.stringify({ actions: [{ type: "add_lesson" }] }),
      outcomeNote: "streak held",
    });
    expect(dossier.student).toEqual({
      userId: "u1",
      name: "Ada",
      email: "ada@x.com",
      country: "NG",
      educationLevel: "SS3",
      curriculum: "WAEC",
    });
    expect(dossier.interests).toEqual(["Algebra", "Percentages", "Trigonometry", "Geometry", "Biology"]);
    expect(dossier.engagement).toEqual({ daysActiveLastWeek: 2, streakDays: 5, daysSinceLastActive: 2 }); // 10-07T00:00 → 10-09T12:00 = 2.5d
    expect(dossier.subjectFocus).toBe("Percentages Bootcamp");
    // Both events kept: same courseId as the Path course (anchor match)
    expect(dossier.quizEvents).toHaveLength(2);
    expect(dossier.quizEvents[0]).toEqual({
      quizId: "q1",
      courseId: "c9",
      topic: "Percentages",
      score: 7,
      total: 10,
      takenAt: "2026-10-08T10:00:00.000Z",
      missedQuestions: [
        { question: "Question 1: what is 10% of ₦600?", userAnswer: "₦60", correctAnswer: "₦120", explanation: "Because 60." },
        ...ELEVEN_FAILED.slice(1, 10).map((fc) => ({
          question: fc.question,
          userAnswer: null,
          correctAnswer: null,
          explanation: fc.explanation,
        })),
      ],
    });
    expect(dossier.quizEvents[0].missedQuestions).toHaveLength(10); // cap, 11th dropped
    expect(dossier.tutorSessions).toEqual([
      { courseId: "c9", lessonId: "l2", summary: "Taught converting %; still weak on word problems.", at: "2026-10-07T15:00:00.000Z" },
    ]);
    expect(dossier.path).toEqual({
      courseId: "c9",
      title: "Percentages Bootcamp",
      sections: [
        { title: "Foundations", lessonTitles: ["What % means", "Converting"], doneFlags: [false, false] },
        { title: "Exam drills", lessonTitles: ["Word problems"], doneFlags: [false] },
      ],
    });
    expect(dossier.examDate).toBe("2026-11-01T00:00:00.000Z");
  });

  it("caps quiz events at the 20 most recent", async () => {
    setDefault(
      prisma.quizResult.findMany,
      Array.from({ length: 21 }, (_, i) => ({ ...QUIZ_ROW, id: `q${i}`, createdAt: d(`2026-10-08T10:00:${String(i).padStart(2, "0")}Z`) }))
    );
    const dossier = await buildDossier("u1");
    expect(dossier.quizEvents).toHaveLength(20);
  });

it("drops cross-subject quiz events (subject-focus coherence — the blanching/programming bug)", async () => {
    // Path course has NO courseId anchor (first run) → dominant weakness
    // (Percentages, 11 missed) wins; the off-subject Fractions quiz is noise.
    setDefault(prisma.quizResult.findMany, [QUIZ_ROW, { ...QUIZ_ROW, id: "q2", topic: "Fractions", failedConcepts: [] }]);
    const dossier = await buildDossier("u1");

    expect(dossier.subjectFocus).toBe("Percentages");
    expect(dossier.quizEvents).toHaveLength(1);
    expect(dossier.quizEvents[0].topic).toBe("Percentages");
  });

  it("queries quiz + tutor data since the last decision log's weekOf"
, async () => {
    setDefault(prisma.agentDecisionLog.findFirst, { weekOf: d("2026-10-02T00:00:00Z"), diagnosis: "D", planJson: {}, outcomeNote: null });
    await buildDossier("u1");
    expect(prisma.agentDecisionLog.findFirst).toHaveBeenCalledWith({ where: { userId: "u1" }, orderBy: { weekOf: "desc" } });
    const quizArgs = (prisma.quizResult.findMany as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(quizArgs).toEqual({ where: { userId: "u1", createdAt: { gte: d("2026-10-02T00:00:00Z") } }, orderBy: { createdAt: "desc" }, take: 20 });
    const tutorArgs = (prisma.tutorSessionSummary.findMany as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(tutorArgs.where.createdAt.gte).toEqual(d("2026-10-02T00:00:00Z"));
    expect(tutorArgs.take).toBe(10);
  });

  it("falls back to a 7-day window when the agent has never run (snapshot null)", async () => {
    const dossier = await buildDossier("u1");
    expect(dossier.lastWeekSnapshot).toBeNull();
    const expectedSince = new Date(NOW.getTime() - 7 * 86_400_000);
    const quizArgs = (prisma.quizResult.findMany as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(Math.abs(quizArgs.where.createdAt.gte.getTime() - expectedSince.getTime())).toBeLessThan(1000);
  });

  it("stringifies + truncates planJson to 500 chars for planSummary", async () => {
    const bigPlan = { blob: "x".repeat(2000) };
    setDefault(prisma.agentDecisionLog.findFirst, { weekOf: NOW, diagnosis: "D", planJson: bigPlan, outcomeNote: null });
    const dossier = await buildDossier("u1");
    expect(dossier.lastWeekSnapshot?.planSummary).toBe(JSON.stringify(bigPlan).slice(0, 500));
    expect(dossier.lastWeekSnapshot?.planSummary).toHaveLength(500);
  });

  it("nulls student educationLevel/curriculum and examDate/path when absent (brand-new student)", async () => {
    setDefault(prisma.user.findUnique, { ...USER, country: null });
    setDefault(getPathCourse, null);
    const dossier = await buildDossier("u1");
    expect(dossier.student).toEqual({
      userId: "u1",
      name: "Ada",
      email: "ada@x.com",
      country: null,
      educationLevel: null,
      curriculum: null,
    });
    expect(dossier.interests).toEqual([]);
    expect(dossier.engagement).toEqual({ daysActiveLastWeek: 0, streakDays: null, daysSinceLastActive: 8 }); // lastLogin 10-01T09:00 → 10-09T12:00
    expect(dossier.quizEvents).toEqual([]);
    expect(dossier.tutorSessions).toEqual([]);
    expect(dossier.path).toBeNull();
    expect(dossier.examDate).toBeNull();
  });

  it("approximates daysActiveLastWeek from quiz dates when the activity feed fails", async () => {
    (prisma.userActivityEvent.findMany as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("activity feed down"));
    setDefault(prisma.quizResult.findMany, [
      { ...QUIZ_ROW, createdAt: d("2026-10-06T09:00:00Z") },
      { ...QUIZ_ROW, id: "q2", createdAt: d("2026-10-06T21:00:00Z") }, // same day
      { ...QUIZ_ROW, id: "q3", createdAt: d("2026-10-08T09:00:00Z") },
    ]);
    const dossier = await buildDossier("u1");
    expect(dossier.engagement.daysActiveLastWeek).toBe(2);
    expect(logger.warn).toHaveBeenCalled();
  });

  it("survives total source failure — every swallable field falls back, never throws", async () => {
    (prisma.agentDecisionLog.findFirst as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("log db down"));
    (prisma.quizResult.findMany as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("quiz db down"));
    (prisma.tutorSessionSummary.findMany as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("tutor db down"));
    (prisma.userActivityEvent.findMany as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("activity db down"));
    (prisma.userProgress.findUnique as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("progress db down"));
    (prisma.agentPathCourse.findUnique as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("path db down"));
    (prisma.course.findMany as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("course db down"));
    (prisma.userOnboardingContext.findUnique as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("onboarding db down"));
    (getPathCourse as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("pathCourse down"));

    const dossier = await buildDossier("u1");

    expect(dossier.lastWeekSnapshot).toBeNull();
    expect(dossier.student).toEqual({ userId: "u1", name: "Ada", email: "ada@x.com", country: "NG", educationLevel: null, curriculum: null });
    expect(dossier.interests).toEqual([]);
    expect(dossier.quizEvents).toEqual([]);
    expect(dossier.tutorSessions).toEqual([]);
    expect(dossier.path).toBeNull();
    expect(dossier.examDate).toBeNull();
    expect(dossier.engagement.daysActiveLastWeek).toBe(0); // quiz fallback also failed → 0
    expect(dossier.engagement.streakDays).toBeNull();
    expect(dossier.engagement.daysSinceLastActive).toBe(8); // still anchored on user.lastLogin
    expect(logger.warn).toHaveBeenCalled();
  });

  it("throws when the user row is missing (student identity is the spine)", async () => {
    setDefault(prisma.user.findUnique, null);
    await expect(buildDossier("ghost")).rejects.toThrow(/not found/);
  });
});

// ── onboarding-context precedence (cold-start upgrade) ───────────────────────
describe("buildDossier — UserOnboardingContext precedence", () => {
  const ONBOARDING = {
    userId: "u1",
    subject: "Mathematics",
    educationLevel: "JSS2",
    curriculum: "NERDC",
    country: "KE",
    interests: ["Chemistry", "Biology"],
  };

  it("declared onboarding context beats course metadata and User.country; interests lead with declared intent", async () => {
    setDefault(prisma.userOnboardingContext.findUnique, ONBOARDING);
    setDefault(prisma.user.findUnique, { ...USER, country: "NG" });
    setDefault(prisma.course.findMany, [
      { mainTopic: "Algebra", metadata: { educationLevel: "SS3", curriculum: "WAEC" } },
      { mainTopic: "Chemistry", metadata: null },
      { mainTopic: "Biology", metadata: null },
      { mainTopic: "Physics", metadata: null },
      { mainTopic: "Geography", metadata: null }, // 5th unique → cap
      { mainTopic: "History", metadata: null },   // 6th unique → dropped
    ]);

    const dossier = await buildDossier("u1");

    expect(dossier.student).toEqual({
      userId: "u1",
      name: "Ada",
      email: "ada@x.com",
      country: "KE", // onboarding beats User
      educationLevel: "JSS2", // onboarding beats course metadata
      curriculum: "NERDC",
    });
    expect(dossier.interests).toEqual(["Chemistry", "Biology", "Algebra", "Physics", "Geography"]);
  });

  it("dedupes interests across both sources (onboarding order wins) and caps at 5", async () => {
    // interests-only context: no educationLevel/curriculum/country declared
    setDefault(prisma.userOnboardingContext.findUnique, {
      userId: "u1",
      educationLevel: null,
      curriculum: null,
      country: null,
      interests: ["Chemistry", "Algebra"],
    });
    setDefault(prisma.course.findMany, [
      { mainTopic: "Algebra", metadata: { educationLevel: "SS3", curriculum: "WAEC" } }, // dup of declared
      { mainTopic: "Chemistry", metadata: null }, // dup of declared
      { mainTopic: "Physics", metadata: null },
      { mainTopic: "Biology", metadata: null },
      { mainTopic: "Geography", metadata: null },
      { mainTopic: "History", metadata: null },
    ]);

    const dossier = await buildDossier("u1");

    expect(dossier.interests).toEqual(["Chemistry", "Algebra", "Physics", "Biology", "Geography"]);
    // educationLevel/curriculum absent from context → course-metadata fallback still works
    expect(dossier.student.educationLevel).toBe("SS3");
    expect(dossier.student.curriculum).toBe("WAEC");
    expect(dossier.student.country).toBe("NG"); // User fallback
  });

  it("blank/empty onboarding strings fall back (course metadata, User.country) — no empty interests leak", async () => {
    setDefault(prisma.userOnboardingContext.findUnique, {
      educationLevel: "",
      curriculum: null,
      country: "   ",
      interests: ["", "  ", "Chemistry"],
    });
    setDefault(prisma.course.findMany, [
      { mainTopic: "Algebra", metadata: { educationLevel: "SS3", curriculum: "WAEC" } },
      { mainTopic: "Chemistry", metadata: null },
    ]);

    const dossier = await buildDossier("u1");

    expect(dossier.student.educationLevel).toBe("SS3");
    expect(dossier.student.curriculum).toBe("WAEC");
    expect(dossier.student.country).toBe("NG");
    expect(dossier.interests).toEqual(["Chemistry", "Algebra"]);
  });
});

describe("shapePathOutline", () => {
  it("shapes the mobile save shape { sections: [...] }", () => {
    expect(shapePathOutline("c9", PATH_CONTENT)).toEqual({
      courseId: "c9",
      title: "Percentages Bootcamp",
      sections: [
        { title: "Foundations", lessonTitles: ["What % means", "Converting"], doneFlags: [false, false] },
        { title: "Exam drills", lessonTitles: ["Word problems"], doneFlags: [false] },
      ],
    });
  });

  it("shapes the bare-array web save shape", () => {
    const content = JSON.stringify([{ title: "Only module", subtopics: [{ title: "Lesson A" }] }]);
    expect(shapePathOutline("c8", content)).toEqual({
      courseId: "c8",
      title: "",
      sections: [{ title: "Only module", lessonTitles: ["Lesson A"], doneFlags: [false] }],
    });
  });

  it("shapes the legacy mainTopic-keyed map", () => {
    const content = JSON.stringify({ Fractions: [{ title: "Halves", subtopics: [{ title: "Half of X" }] }] });
    expect(shapePathOutline("c7", content)).toEqual({
      courseId: "c7",
      title: "",
      sections: [{ title: "Halves", lessonTitles: ["Half of X"], doneFlags: [false] }],
    });
  });

  it("accepts already-parsed content (what pathCourse.ts as landed returns)", () => {
    expect(shapePathOutline("c9", JSON.parse(PATH_CONTENT))).toEqual({
      courseId: "c9",
      title: "Percentages Bootcamp",
      sections: [
        { title: "Foundations", lessonTitles: ["What % means", "Converting"], doneFlags: [false, false] },
        { title: "Exam drills", lessonTitles: ["Word problems"], doneFlags: [false] },
      ],
    });
  });

  it("returns null for malformed or section-less content", () => {
    expect(shapePathOutline("c1", "not json {")).toBeNull();
    expect(shapePathOutline("c1", JSON.stringify({ foo: "bar" }))).toBeNull();
    expect(shapePathOutline("c1", "")).toBeNull();
  });
});
