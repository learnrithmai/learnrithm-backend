// tests/controllers/roadmapController.spec.ts
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Request, Response } from "express";

// vi.hoisted ensures the mock fn objects exist BEFORE vi.mock factories run
// (vi.mock is hoisted above all imports by vitest's transform — without
// hoisted(), the factory would reference a `const` that isn't initialized yet).
const { generateCourseTopicsMock, costTrackMock } = vi.hoisted(() => ({
  generateCourseTopicsMock: vi.fn(),
  costTrackMock: vi.fn(),
}));

// Mock the centralized, cost-tracked OpenAI service used by /course/roadmap.
// The controller reuses `generateCourseTopics` (same method as /ai/generate-topics).
vi.mock("../../src/services/openai/openaiService", () => ({
  default: { generateCourseTopics: generateCourseTopicsMock },
}));

// Mock the cost tracker (writes to Prisma in real life — keep tests DB-free).
vi.mock("../../src/services/openai/costTracker", () => ({
  default: { track: costTrackMock },
}));

import { generateRoadmap } from "../../src/controllers/roadmapController";

function mockRes() {
  return {
    status: vi.fn().mockReturnThis(),
    json: vi.fn(),
  } as unknown as Response;
}

function reqWith(body: Record<string, unknown> = {}): Request {
  return { body } as unknown as Request;
}

/**
 * AI-shaped topic payload as produced by `openaiService.generateCourseTopics`:
 * `{ topics: [{ title, description, subtopics: ["s1", ...] }] }` (subtopics as
 * STRINGS). The controller coerces these into `{ title }` objects.
 */
function aiContent(topics: Array<{ title: string; subtopics?: string[] }>) {
  return JSON.stringify({
    topics: topics.map((t) => ({
      title: t.title,
      description: "brief",
      subtopics: t.subtopics ?? [],
    })),
  });
}

const AI_TOPICS = [
  { title: "Cell Biology", subtopics: ["Cell structure", "Cell transport"] },
  { title: "Genetics", subtopics: ["DNA", "Inheritance"] },
  { title: "Ecology", subtopics: ["Ecosystems", "Energy flow"] },
  { title: "Evolution", subtopics: ["Natural selection"] },
  { title: "Human Physiology", subtopics: ["Digestion", "Respiration"] },
];

describe("generateRoadmap controller", () => {
  beforeEach(() => {
    generateCourseTopicsMock.mockReset();
    costTrackMock.mockReset();
    generateCourseTopicsMock.mockResolvedValue({
      content: aiContent(AI_TOPICS),
      model: "gpt-4o-mini",
      usage: { prompt_tokens: 100, completion_tokens: 200, total_tokens: 300 },
    });
    costTrackMock.mockResolvedValue(undefined);
  });

  it("rejects with 400 when subject is missing", async () => {
    const res = mockRes();
    await generateRoadmap(reqWith({}), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect((res.json as ReturnType<typeof vi.fn>).mock.calls[0][0]).toEqual({
      error: "subject is required",
    });
    expect(generateCourseTopicsMock).not.toHaveBeenCalled();
  });

  it("rejects with 400 when subject is an empty/whitespace string", async () => {
    const res = mockRes();
    await generateRoadmap(reqWith({ subject: "   " }), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(generateCourseTopicsMock).not.toHaveBeenCalled();
  });

  it("returns 200 with { subject, topics } in the course-topic shape (>=1 topic)", async () => {
    const res = mockRes();
    await generateRoadmap(reqWith({ subject: "Biology" }), res);

    expect(res.status).toHaveBeenCalledWith(200);
    const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];

    expect(payload.subject).toBe("Biology");
    expect(Array.isArray(payload.topics)).toBe(true);
    expect(payload.topics.length).toBeGreaterThanOrEqual(1);

    for (const topic of payload.topics) {
      expect(topic).toEqual(
        expect.objectContaining({
          id: expect.any(String),
          title: expect.any(String),
          order: expect.any(Number),
          subtopics: expect.any(Array),
        }),
      );
      // Subtopics are coerced to { title } objects (AI returns strings).
      for (const s of topic.subtopics) {
        expect(s).toEqual({ title: expect.any(String) });
      }
    }
  });

  it("reuses the centralized AI service (generateCourseTopics) with the subject + level", async () => {
    const res = mockRes();
    await generateRoadmap(reqWith({ subject: "  Algebra  ", level: "igcse" }), res);

    expect(generateCourseTopicsMock).toHaveBeenCalledTimes(1);
    expect(generateCourseTopicsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        courseName: "Algebra", // trimmed original case for the prompt
        educationLevel: "igcse",
      }),
    );
    // Subject echoed back is the trimmed value.
    const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(payload.subject).toBe("Algebra");
  });

  it("tracks cost on the AI success path via the centralized costTracker", async () => {
    const res = mockRes();
    await generateRoadmap(reqWith({ subject: "Chemistry" }), res);

    expect(costTrackMock).toHaveBeenCalledTimes(1);
    expect(costTrackMock).toHaveBeenCalledWith(
      expect.objectContaining({
        endpoint: "generate-roadmap",
        model: "gpt-4o-mini",
      }),
    );
  });

  it("falls back to a deterministic roadmap when the AI call rejects (no 500)", async () => {
    generateCourseTopicsMock.mockRejectedValueOnce(new Error("AI is down"));
    const res = mockRes();
    await generateRoadmap(reqWith({ subject: "underwater-basket-weaving" }), res);

    expect(res.status).toHaveBeenCalledWith(200);
    const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];

    expect(payload.subject).toBe("underwater-basket-weaving");
    expect(payload.topics.length).toBeGreaterThanOrEqual(1);
    // Every fallback topic is non-empty and well-shaped.
    for (const topic of payload.topics) {
      expect(typeof topic.title).toBe("string");
      expect(topic.title.length).toBeGreaterThan(0);
      expect(topic.subtopics.length).toBeGreaterThanOrEqual(1);
    }
    // AI failed → no tokens consumed → no cost tracked.
    expect(costTrackMock).not.toHaveBeenCalled();
  });

  it("falls back when the AI returns unparseable / empty topics (still 200, no throw)", async () => {
    generateCourseTopicsMock.mockResolvedValueOnce({
      content: "not json at all",
      model: "gpt-4o-mini",
    });
    const res = mockRes();
    await generateRoadmap(reqWith({ subject: "History" }), res);

    expect(res.status).toHaveBeenCalledWith(200);
    const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(payload.topics.length).toBeGreaterThanOrEqual(1);
  });

  it("falls back when the AI returns an empty topics array", async () => {
    generateCourseTopicsMock.mockResolvedValueOnce({
      content: JSON.stringify({ topics: [] }),
      model: "gpt-4o-mini",
    });
    const res = mockRes();
    await generateRoadmap(reqWith({ subject: "Physics" }), res);

    expect(res.status).toHaveBeenCalledWith(200);
    const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(payload.topics.length).toBeGreaterThanOrEqual(1);
  });

  it("fallback roadmap is deterministic and seeded with the subject", async () => {
    generateCourseTopicsMock.mockRejectedValueOnce(new Error("down"));
    const res = mockRes();
    await generateRoadmap(reqWith({ subject: "Geology" }), res);

    const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
    // First fallback template is "Foundations of <subject>".
    expect(payload.topics[0].title).toContain("Geology");
    // Deterministic: same input → identical titles + subtopic counts.
    const titles = payload.topics.map((t: { title: string }) => t.title);
    expect(titles).toEqual([
      "Foundations of Geology",
      "Core concepts",
      "Exam technique",
      "Past papers & practice",
    ]);
  });
});
