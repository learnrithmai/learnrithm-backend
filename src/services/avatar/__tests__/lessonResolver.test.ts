import { describe, it, expect } from "vitest";
import { findLessonForAvatar } from "../lessonResolver";

const courseContent = {
  sections: [
    {
      title: "Module 1",
      subtopics: [
        { title: "Vectors intro", theory: "Theory A", objective: "Obj A", concepts: ["vec"], keyTakeaways: ["k1"], done: false },
        { title: "Scalars", theory: "Theory B", done: false },
      ],
    },
  ],
};

describe("findLessonForAvatar", () => {
  it("resolves a virtual lesson id to the normalized lesson shape", () => {
    const lesson = findLessonForAvatar(courseContent, "lesson-0-1");
    expect(lesson).toMatchObject({ id: "lesson-0-1", title: "Scalars", content: "Theory B" });
  });
  it("maps theory → content and keeps extras when present", () => {
    const lesson = findLessonForAvatar(courseContent, "lesson-0-0");
    expect(lesson!.content).toBe("Theory A");
    expect(lesson!.objective).toBe("Obj A");
    expect(lesson!.concepts).toEqual(["vec"]);
    expect(lesson!.keyTakeaways).toEqual(["k1"]);
  });
  it("tolerates lessons without extras (extras stay undefined)", () => {
    const lesson = findLessonForAvatar(courseContent, "lesson-0-1");
    expect(lesson!.objective).toBeNull();
    expect(lesson!.concepts).toBeUndefined();
  });
  it("returns null for an unknown id or malformed input", () => {
    expect(findLessonForAvatar(courseContent, "lesson-9-9")).toBeNull();
    expect(findLessonForAvatar(courseContent, "nonsense")).toBeNull();
    expect(findLessonForAvatar(null, "lesson-0-0")).toBeNull();
  });

  // Web-created courses store content as a BARE ARRAY of topics (see
  // course-controller enrichCourseMetadata) — same indexing semantics as
  // sections (topics[m].subtopics[n]). Additive fallback; the sections path
  // above is untouched so mobile-created courses resolve byte-identically.
  describe("bare-array (web-created) content", () => {
    const arrayContent = [
      {
        title: "JavaScript basics",
        subtopics: [
          { title: "What is JavaScript?", theory: "JS theory", objective: "Learn JS", concepts: ["js"] },
          { title: "Variables", theory: "Var theory" },
        ],
      },
      { title: "Advanced", subtopics: [{ title: "Closures", theory: "Closure theory" }] },
    ];

    it("resolves lesson ids against topics[m].subtopics[n]", () => {
      expect(findLessonForAvatar(arrayContent, "lesson-0-0")).toMatchObject({
        id: "lesson-0-0",
        title: "What is JavaScript?",
        content: "JS theory",
        objective: "Learn JS",
        concepts: ["js"],
      });
      expect(findLessonForAvatar(arrayContent, "lesson-1-0")).toMatchObject({
        id: "lesson-1-0",
        title: "Closures",
        content: "Closure theory",
      });
    });

    it("tolerates missing extras and unknown ids, same as sections", () => {
      expect(findLessonForAvatar(arrayContent, "lesson-0-1")!.keyTakeaways).toBeUndefined();
      expect(findLessonForAvatar(arrayContent, "lesson-9-9")).toBeNull();
      expect(findLessonForAvatar(arrayContent, "lesson-0-5")).toBeNull();
    });
  });
});
