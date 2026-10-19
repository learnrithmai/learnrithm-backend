/**
 * Jerry's Path — executor tests (Stream J4).
 *
 * All I/O is mocked at the module boundary:
 *  - `./pathCourse`      (Stream J1, in-flight) — DB owner of the Path course
 *  - `openaiService`     — lesson generation + the judge call
 * No prisma, no network, no real AI. Run:
 *   npx vitest run src/services/agentPath/__tests__/executor.test.ts
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

// ── Mock the pathCourse module — DB functions replaced, but carryOverCompletion
//    is J1's REAL pure function (no prisma inside) wrapped in a spy, so the
//    carry-over tests exercise the actual contract. ──────────────────────────
vi.mock("@/services/agentPath/pathCourse", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/services/agentPath/pathCourse")>();
  const realCarry = actual.carryOverCompletion;
  return {
    ...actual,
    getPathCourse: vi.fn(),
    createPathCourse: vi.fn(),
    rebuildPathContent: vi.fn(),
    carryOverCompletion: vi.fn((oldS: unknown, newS: unknown) => realCarry(oldS, newS)),
    appendDecisionLog: vi.fn(),
  };
});

// ── Mock openaiService (generation + judge) ─────────────────────────────────
vi.mock("@/services/openai/openaiService", () => ({
  default: {
    generateSubtopicContent: vi.fn(),
    chatCompletion: vi.fn(),
    getModel: vi.fn(() => "test-model"),
  },
}));

// ── Mock video selection (real one would hit YouTube and stall the suite) ───
vi.mock("@/services/course/adaptive/lessonGenerator", () => ({
  selectVideoForLesson: vi.fn(async () => null),
}));

import { applyPlan, internals } from "@/services/agentPath/executor";
import type { PathPlan, PlanAction } from "@/services/agentPath/types";
import openaiService from "@/services/openai/openaiService";
import {
  getPathCourse,
  createPathCourse,
  rebuildPathContent,
  carryOverCompletion,
  appendDecisionLog,
} from "@/services/agentPath/pathCourse";

// ── Helpers ──────────────────────────────────────────────────────────────────

function makePlan(actions: PlanAction[], overrides: Partial<PathPlan> = {}): PathPlan {
  return {
    updated_mastery_notes: "notes",
    diagnosis: "Chidi loses marks by solving before finishing reading the question.",
    actions,
    student_message: "I rebuilt your course around last week's mistakes.",
    email_subject: "Chidi, I marked your quiz.",
    confidence: "high",
    ...overrides,
  };
}

const PASSING_VERDICT = { accuracy: 9, level_fit: 9, weakness_fit: 9, reason: "solid" };
const FAILING_VERDICT = { accuracy: 4, level_fit: 8, weakness_fit: 8, reason: "wrong math in example 2" };

function mockJudgeVerdict(v: { accuracy: number; level_fit: number; weakness_fit: number; reason: string }) {
  (openaiService.chatCompletion as ReturnType<typeof vi.fn>).mockResolvedValue({
    content: JSON.stringify(v),
    model: "test-model",
  });
}

function mockGeneration(theory = "Generated theory paragraphs about the topic.") {
  (openaiService.generateSubtopicContent as ReturnType<typeof vi.fn>).mockResolvedValue({
    content: theory,
    model: "test-model",
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
}

/** getPathCourse's real return shape: { courseId, content } — content is the
 *  parsed {sections:[…]} doc. */
function snapshot(sections: unknown[], overrides: Record<string, unknown> = {}) {
  return {
    courseId: "course-1",
    content: { sections },
    ...overrides,
  };
}

const add = (topic: string, position: "start" | string = "start", difficulty: "easier" | "same" | "harder" = "same"): PlanAction => ({
  type: "add_lesson",
  topic,
  objective: `Master ${topic.toLowerCase()}`,
  difficulty,
  position: position as "start" | (`after:` & string),
});

beforeEach(() => {
  vi.clearAllMocks();
  (openaiService.getModel as ReturnType<typeof vi.fn>).mockReturnValue("test-model");

  // pathCourse defaults (carryOverCompletion stays REAL)
  (getPathCourse as ReturnType<typeof vi.fn>).mockResolvedValue(null);
  (createPathCourse as ReturnType<typeof vi.fn>).mockResolvedValue("course-new");
  (rebuildPathContent as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
  (appendDecisionLog as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);

  mockGeneration();
  mockJudgeVerdict(PASSING_VERDICT);
});

// ── Shadow mode ──────────────────────────────────────────────────────────────

describe("applyPlan — shadow mode", () => {
  it("logs the plan and performs ZERO path writes", async () => {
    const plan = makePlan([add("Equivalent Fractions")]);

    const result = await applyPlan("u1", plan, { shadow: true });

    expect(result).toEqual({
      courseId: "",
      created: false,
      lessonsAdded: [],
      lessonsRemoved: [],
      reordered: [],
      generationFailures: [],
    });
    expect(getPathCourse).not.toHaveBeenCalled();
    expect(createPathCourse).not.toHaveBeenCalled();
    expect(rebuildPathContent).not.toHaveBeenCalled();
    expect(carryOverCompletion).not.toHaveBeenCalled();
    expect(openaiService.generateSubtopicContent).not.toHaveBeenCalled();

    // The plan IS logged (rollout phase 1: eyeball plans in AgentDecisionLog).
    expect(appendDecisionLog).toHaveBeenCalledTimes(1);
    const [entry] = (appendDecisionLog as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(entry.userId).toBe("u1");
    expect(entry.planJson).toEqual(plan);
    expect(entry.actionsApplied).toEqual([]);
  });
});

// ── First run (no Path course yet) ───────────────────────────────────────────

describe("applyPlan — create on first run", () => {
  it("creates the Path from the plan's add_lesson actions, title = primary topic", async () => {
    const plan = makePlan([
      add("Equivalent Fractions", "start"),
      add("Adding Fractions", "after:Equivalent Fractions"),
    ]);

    const result = await applyPlan("u1", plan);

    expect(result.created).toBe(true);
    expect(result.courseId).toBe("course-new");
    expect(result.lessonsAdded).toEqual([
      { topic: "Equivalent Fractions", title: "Equivalent Fractions" },
      { topic: "Adding Fractions", title: "Adding Fractions" },
    ]);
    expect(result.generationFailures).toEqual([]);

    expect(createPathCourse).toHaveBeenCalledTimes(1);
    const [uid, spec] = (createPathCourse as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(uid).toBe("u1");
    // REAL content title — "Equivalent Fractions", not "Your Path".
    expect(spec.title).toBe("Equivalent Fractions");
    expect(spec.subject).toBe("Equivalent Fractions");
    expect(spec.sections).toHaveLength(1);
    expect(spec.sections[0].subtopics.map((l: { title: string }) => l.title)).toEqual([
      "Equivalent Fractions",
      "Adding Fractions",
    ]);
    // New lessons start uncompleted.
    expect(spec.sections[0].subtopics.every((l: { done: boolean }) => l.done === false)).toBe(true);
  });

  it("generates theory via the existing subtopic-content machinery with the difficulty honored", async () => {
    await applyPlan("u1", makePlan([add("Equivalent Fractions", "start", "easier")]));

    expect(openaiService.generateSubtopicContent).toHaveBeenCalledWith(
      expect.objectContaining({
        subtopicTitle: "Equivalent Fractions",
        educationLevel: "Beginner", // difficulty "easier" maps down
        contentType: "Text",
      }),
    );
  });

  it("attaches a YouTube video to generated lessons via the adaptive video pipeline", async () => {
    const { selectVideoForLesson } = await import("@/services/course/adaptive/lessonGenerator");
    (selectVideoForLesson as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      videoId: "dQw4w9WgXcQ",
      reason: "test selection",
    });

    await applyPlan("u1", makePlan([add("Equivalent Fractions")]));

    // The video id rides the lesson object into the persisted sections
    // (first run persists via createPathCourse; later runs via rebuildPathContent).
    expect(createPathCourse).toHaveBeenCalledWith(
      "u1",
      expect.objectContaining({
        sections: expect.arrayContaining([
          expect.objectContaining({
            subtopics: expect.arrayContaining([
              expect.objectContaining({ title: expect.any(String), youtube: "dQw4w9WgXcQ" }),
            ]),
          }),
        ]),
      }),
    );
  });

  it("still creates the lesson when video selection fails (video is best-effort)", async () => {
    const { selectVideoForLesson } = await import("@/services/course/adaptive/lessonGenerator");
    (selectVideoForLesson as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("yt down"));

    const result = await applyPlan("u1", makePlan([add("Equivalent Fractions")]));

    expect(result.created).toBe(true);
    expect(result.lessonsAdded).toHaveLength(1);
  });

  it("creates nothing when there is no Path and the plan has no add_lesson actions", async () => {
    const result = await applyPlan("u1", makePlan([{ type: "keep_as_is", reason: "nothing to do" }]));

    expect(result.created).toBe(false);
    expect(createPathCourse).not.toHaveBeenCalled();
    expect(openaiService.generateSubtopicContent).not.toHaveBeenCalled();
  });

  it("does not create an empty course when every lesson fails the judge", async () => {
    mockJudgeVerdict(FAILING_VERDICT);

    const result = await applyPlan("u1", makePlan([add("Equivalent Fractions")]));

    expect(result.created).toBe(false);
    expect(result.generationFailures).toEqual(["Equivalent Fractions"]);
    expect(createPathCourse).not.toHaveBeenCalled();
  });
});

// ── Existing path: add + judge ───────────────────────────────────────────────

describe("applyPlan — existing path, add_lesson", () => {
  const existing = [
    {
      title: "Fractions",
      subtopics: [
        { title: "Intro to Fractions", theory: "old theory", done: false },
        { title: "Equivalent Forms", theory: "old theory 2", done: true },
      ],
    },
  ];

  it("inserts the generated lesson after the anchor and rebuilds", async () => {
    (getPathCourse as ReturnType<typeof vi.fn>).mockResolvedValue(snapshot(existing));

    const result = await applyPlan("u1", makePlan([add("Comparing Fractions", "after:Equivalent Forms")]));

    expect(result.created).toBe(false);
    expect(result.courseId).toBe("course-1");
    expect(result.lessonsAdded).toEqual([{ topic: "Comparing Fractions", title: "Comparing Fractions" }]);

    // carryOverCompletion(oldContentDoc, newSectionsArray) then rebuild(userId, carried)
    const carryMock = carryOverCompletion as ReturnType<typeof vi.fn>;
    const [oldSections, newSections] = carryMock.mock.calls[0];
    expect(oldSections).toEqual({ sections: existing });
    expect(Array.isArray(newSections)).toBe(true);
    expect(newSections[0].subtopics.map((l: { title: string }) => l.title)).toEqual([
      "Intro to Fractions",
      "Equivalent Forms",
      "Comparing Fractions",
    ]);
    expect(rebuildPathContent).toHaveBeenCalledWith("u1", carryMock.mock.results[0].value);
  });

  it("judge fail once → regenerates and keeps the lesson on second pass", async () => {
    (getPathCourse as ReturnType<typeof vi.fn>).mockResolvedValue(snapshot(existing));
    (openaiService.chatCompletion as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({ content: JSON.stringify(FAILING_VERDICT), model: "test-model" })
      .mockResolvedValueOnce({ content: JSON.stringify(PASSING_VERDICT), model: "test-model" });

    const result = await applyPlan("u1", makePlan([add("Comparing Fractions")]));

    expect(openaiService.generateSubtopicContent).toHaveBeenCalledTimes(2); // regenerate ONCE
    expect(result.generationFailures).toEqual([]);
    expect(result.lessonsAdded).toHaveLength(1);
    expect(rebuildPathContent).toHaveBeenCalledTimes(1);
  });

  it("judge fail twice → action dropped, topic recorded, later actions still run", async () => {
    (getPathCourse as ReturnType<typeof vi.fn>).mockResolvedValue(snapshot(existing));
    // Judge rejects only "Bad Topic" (both attempts); anything else passes.
    (openaiService.chatCompletion as ReturnType<typeof vi.fn>).mockImplementation(
      (_messages: unknown) =>
        JSON.stringify(_messages).includes("Bad Topic")
          ? Promise.resolve({ content: JSON.stringify(FAILING_VERDICT), model: "test-model" })
          : Promise.resolve({ content: JSON.stringify(PASSING_VERDICT), model: "test-model" }),
    );

    const result = await applyPlan(
      "u1",
      makePlan([add("Bad Topic", "start"), add("Good Topic", "after:Bad Topic")]),
    );

    expect(result.generationFailures).toEqual(["Bad Topic"]);
    expect(result.lessonsAdded).toEqual([{ topic: "Good Topic", title: "Good Topic" }]);
    // "Good Topic" wanted after:"Bad Topic" — anchor dropped, falls back to append.
    const newSections = (carryOverCompletion as ReturnType<typeof vi.fn>).mock.calls[0][1];
    expect(newSections[0].subtopics.map((l: { title: string }) => l.title)).toEqual([
      "Intro to Fractions",
      "Equivalent Forms",
      "Good Topic",
    ]);
    expect(rebuildPathContent).toHaveBeenCalledTimes(1);
  });

  it("generation throwing is isolated: topic logged, run continues", async () => {
    (getPathCourse as ReturnType<typeof vi.fn>).mockResolvedValue(snapshot(existing));
    // BOTH generation attempts for "Broken Topic" fail (the executor retries
    // generation once), the next topic's generation succeeds.
    (openaiService.generateSubtopicContent as ReturnType<typeof vi.fn>)
      .mockRejectedValueOnce(new Error("OpenAI down"))
      .mockRejectedValueOnce(new Error("OpenAI down again"))
      .mockResolvedValue({ content: "good theory", model: "test-model" });

    const result = await applyPlan("u1", makePlan([add("Broken Topic"), add("Solid Topic")]));

    expect(result.generationFailures).toEqual(["Broken Topic"]);
    expect(result.lessonsAdded).toEqual([{ topic: "Solid Topic", title: "Solid Topic" }]);
    expect(rebuildPathContent).toHaveBeenCalledTimes(1);
  });
});

// ── Carry-over ───────────────────────────────────────────────────────────────

describe("applyPlan — carry-over preserves completion", () => {
  it("completion flags survive a rebuild that adds a new lesson (real carryOverCompletion)", async () => {
    const existing = [
      {
        title: "Fractions",
        subtopics: [
          { title: "Intro to Fractions", theory: "t", done: true },
          { title: "Equivalent Forms", theory: "t2", done: true },
        ],
      },
    ];
    (getPathCourse as ReturnType<typeof vi.fn>).mockResolvedValue(snapshot(existing));

    await applyPlan("u1", makePlan([add("Comparing Fractions", "after:Equivalent Forms")]));

    // J1's REAL pure function ran (old = raw content doc, new = bare array).
    const carryMock = carryOverCompletion as ReturnType<typeof vi.fn>;
    expect(carryMock).toHaveBeenCalledTimes(1);
    const [oldArg, newArg] = carryMock.mock.calls[0];
    expect(oldArg).toEqual({ sections: existing });
    expect(Array.isArray(newArg)).toBe(true);

    const carried = (rebuildPathContent as ReturnType<typeof vi.fn>).mock.calls[0][1];
    const lessons = carried[0].subtopics;
    expect(lessons.find((l: { title: string }) => l.title === "Intro to Fractions").done).toBe(true);
    expect(lessons.find((l: { title: string }) => l.title === "Equivalent Forms").done).toBe(true);
    expect(lessons.find((l: { title: string }) => l.title === "Comparing Fractions").done).toBe(false);
  });
});

// ── Remove / reorder / schedule_review ──────────────────────────────────────

describe("applyPlan — remove, reorder, schedule_review", () => {
  const existing = [
    {
      title: "Fractions",
      subtopics: [
        { title: "Intro to Fractions", theory: "t", done: false },
        { title: "Multiplying Fractions", theory: "t2", done: false },
        { title: "Word Problems", theory: "t3", done: false },
      ],
    },
  ];

  it("removes a lesson by title match (case-insensitive)", async () => {
    (getPathCourse as ReturnType<typeof vi.fn>).mockResolvedValue(snapshot(existing));

    const result = await applyPlan("u1", makePlan([{ type: "remove_lesson", title: "multiplying fractions", reason: "too hard" }]));

    expect(result.lessonsRemoved).toEqual(["Multiplying Fractions"]);
    const newSections = (carryOverCompletion as ReturnType<typeof vi.fn>).mock.calls[0][1];
    expect(newSections[0].subtopics.map((l: { title: string }) => l.title)).toEqual([
      "Intro to Fractions",
      "Word Problems",
    ]);
    expect(rebuildPathContent).toHaveBeenCalledTimes(1);
  });

  it("records not_found for a remove with no matching title and skips the rebuild", async () => {
    (getPathCourse as ReturnType<typeof vi.fn>).mockResolvedValue(snapshot(existing));

    const result = await applyPlan("u1", makePlan([{ type: "remove_lesson", title: "Ghost Lesson", reason: "x" }]));

    expect(result.lessonsRemoved).toEqual([]);
    expect(rebuildPathContent).not.toHaveBeenCalled();
    expect(appendDecisionLog).toHaveBeenCalledTimes(1);
  });

  it("reorders a lesson to the start", async () => {
    (getPathCourse as ReturnType<typeof vi.fn>).mockResolvedValue(snapshot(existing));

    const result = await applyPlan("u1", makePlan([{ type: "reorder", title: "Word Problems", moveTo: "start" }]));

    expect(result.reordered).toEqual(["Word Problems"]);
    const newSections = (carryOverCompletion as ReturnType<typeof vi.fn>).mock.calls[0][1];
    expect(newSections[0].subtopics[0].title).toBe("Word Problems");
  });

  it("reorders a lesson to the end", async () => {
    (getPathCourse as ReturnType<typeof vi.fn>).mockResolvedValue(snapshot(existing));

    const result = await applyPlan("u1", makePlan([{ type: "reorder", title: "Multiplying Fractions", moveTo: "end" }]));

    expect(result.reordered).toEqual(["Multiplying Fractions"]);
    const newSections = (carryOverCompletion as ReturnType<typeof vi.fn>).mock.calls[0][1];
    expect(newSections[0].subtopics[2].title).toBe("Multiplying Fractions");
  });

  it("records schedule_review into the NEXT plan's context (AgentDecisionLog.actionsApplied)", async () => {
    (getPathCourse as ReturnType<typeof vi.fn>).mockResolvedValue(snapshot(existing));

    const result = await applyPlan(
      "u1",
      makePlan([{ type: "schedule_review", topic: "Equivalent Forms", inDays: 3 }]),
    );

    // No structural change → no rebuild, but the review IS queued for next week.
    expect(rebuildPathContent).not.toHaveBeenCalled();
    expect(carryOverCompletion).not.toHaveBeenCalled();
    expect(result.courseId).toBe("course-1");

    const [entry] = (appendDecisionLog as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(entry.actionsApplied).toEqual([
      { type: "schedule_review", topic: "Equivalent Forms", inDays: 3, status: "queued_next_plan" },
    ]);
  });

  it("always appends a decision log entry for a normal run, with the env model", async () => {
    (getPathCourse as ReturnType<typeof vi.fn>).mockResolvedValue(snapshot(existing));
    await applyPlan("u1", makePlan([{ type: "keep_as_is", reason: "fine as is" }]));

    const [entry] = (appendDecisionLog as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(entry.userId).toBe("u1");
    expect(entry.diagnosis).toContain("Chidi");
    expect(entry.model).toBe("test-model"); // openaiService.getModel() — sourced from OPENAI_MODEL
    expect(entry.weekOf).toBeInstanceOf(Date);
    expect(entry.planJson).toEqual(makePlan([{ type: "keep_as_is", reason: "fine as is" }]));
  });
});

// ── Judge internals ─────────────────────────────────────────────────────────

describe("judgeLesson", () => {
  const ctx = {
    topic: "Equivalent Fractions",
    objective: "Master equivalent fractions",
    difficulty: "same",
    diagnosis: "Chidi loses marks by solving before finishing reading.",
    educationLevel: "Intermediate",
  };

  it("passes when every dimension scores >= 7", async () => {
    mockJudgeVerdict(PASSING_VERDICT);
    const verdict = await internals.judgeLesson({ title: "T", theory: "body" }, ctx);
    expect(verdict.pass).toBe(true);
    // Second AI call — no hardcoded model anywhere.
    const [, opts] = (openaiService.chatCompletion as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(opts?.model).toBeUndefined();
  });

  it("fails when any dimension scores below the threshold", async () => {
    mockJudgeVerdict({ accuracy: 9, level_fit: 9, weakness_fit: 3, reason: "off-target" });
    const verdict = await internals.judgeLesson({ title: "T", theory: "body" }, ctx);
    expect(verdict.pass).toBe(false);
    expect(verdict.reason).toBe("off-target");
  });

  it("fails safely on unparsable judge output", async () => {
    (openaiService.chatCompletion as ReturnType<typeof vi.fn>).mockResolvedValue({
      content: "I think this lesson is fine!",
      model: "test-model",
    });
    const verdict = await internals.judgeLesson({ title: "T", theory: "body" }, ctx);
    expect(verdict.pass).toBe(false);
  });

  it("fails safely when the judge call itself throws", async () => {
    (openaiService.chatCompletion as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("timeout"));
    const verdict = await internals.judgeLesson({ title: "T", theory: "body" }, ctx);
    expect(verdict.pass).toBe(false);
  });
});

// ── Difficulty mapping ──────────────────────────────────────────────────────

describe("difficultyToLevel", () => {
  it("maps the plan's relative difficulty onto the machinery's educationLevel knob", () => {
    expect(internals.difficultyToLevel("easier")).toBe("Beginner");
    expect(internals.difficultyToLevel("same")).toBe("Intermediate");
    expect(internals.difficultyToLevel("harder")).toBe("Advanced");
  });
});
