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
});
