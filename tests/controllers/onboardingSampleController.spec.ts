// tests/controllers/onboardingSampleController.spec.ts
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Request, Response } from "express";

// vi.hoisted ensures the mock objects exist BEFORE vi.mock factories run
// (vi.mock is hoisted above all imports by vitest's transform).
const { generateQuizMock, searchYouTubeMock } = vi.hoisted(() => ({
  generateQuizMock: vi.fn(),
  searchYouTubeMock: vi.fn(),
}));

// Mock the centralized, cost-tracked OpenAI service used by /ai/generate-quiz.
vi.mock("../../src/services/openai/openaiService", () => ({
  default: { generateQuiz: generateQuizMock },
}));

// Mock the YouTube helper used by the course flow.
vi.mock("../../src/services/youtube/youtubeService", () => ({
  searchYouTubeVideos: searchYouTubeMock,
}));

import { getOnboardingSample } from "../../src/controllers/onboardingSampleController";
import { ONBOARDING_SAMPLE_QUESTIONS } from "../../src/data/onboardingSampleQuestions";

function mockRes() {
  return {
    status: vi.fn().mockReturnThis(),
    json: vi.fn(),
  } as unknown as Response;
}

function reqWith(subject?: string, level?: string): Request {
  const query: Record<string, string> = {};
  if (subject !== undefined) query.subject = subject;
  if (level !== undefined) query.level = level;
  return { query } as unknown as Request;
}

/**
 * Three valid AI-style questions. The centralized service prompts the model to
 * return `correctAnswer` as a LETTER ("A".."D"); the controller must resolve
 * each to a 0-based index.
 */
const AI_QUESTIONS = [
  {
    question: "Which is the longest river on Earth?",
    options: ["Nile", "Amazon", "Thames", "Mississippi"],
    correctAnswer: "A",
    explanation: "The Nile is widely cited as the longest river on Earth.",
    difficulty: "easy",
  },
  {
    question: "What is the capital of Japan?",
    options: ["Seoul", "Beijing", "Tokyo", "Bangkok"],
    correctAnswer: "C",
    explanation: "Tokyo is the capital city of Japan.",
    difficulty: "easy",
  },
  {
    question: "On which continent is the Sahara Desert?",
    options: ["Asia", "Africa", "Europe", "Australia"],
    correctAnswer: "B",
    explanation: "The Sahara is the world's largest hot desert, located in Africa.",
    difficulty: "easy",
  },
];

function aiContent() {
  return JSON.stringify({ questions: AI_QUESTIONS });
}

describe("getOnboardingSample controller", () => {
  beforeEach(() => {
    generateQuizMock.mockReset();
    searchYouTubeMock.mockReset();
    generateQuizMock.mockResolvedValue({
      content: aiContent(),
      model: "gpt-4o-mini",
    });
    // By default: YouTube returns one video per query.
    searchYouTubeMock.mockResolvedValue({
      videos: [{ videoId: "vid-123", title: "t" }],
    });
  });

  it("calls the centralized AI service with topic + numberOfQuestions: 3", async () => {
    const res = mockRes();
    await getOnboardingSample(reqWith("Geography"), res);

    expect(generateQuizMock).toHaveBeenCalledTimes(1);
    expect(generateQuizMock).toHaveBeenCalledWith(
      expect.objectContaining({
        topic: "Geography", // original case kept for the prompt
        numberOfQuestions: 3,
        difficulty: "easy",
      }),
    );
  });

  it("returns 200 with an array of 3 AI questions in the onboarding shape", async () => {
    const res = mockRes();
    await getOnboardingSample(reqWith("Geography"), res);

    expect(res.status).toHaveBeenCalledWith(200);
    const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];

    expect(Array.isArray(payload)).toBe(true);
    expect(payload).toHaveLength(3);

    for (const q of payload) {
      expect(q).toEqual(
        expect.objectContaining({
          id: expect.any(String),
          subject: "geography", // normalized to lowercase
          question: expect.any(String),
          options: expect.any(Array),
          correctAnswer: expect.any(Number),
          explanation: expect.any(String),
          difficulty: expect.stringMatching(/^(easy|medium)$/),
          explanationVideo: expect.any(String),
        }),
      );
      expect(q.options.length).toBeGreaterThanOrEqual(2);
      expect(q.correctAnswer).toBeGreaterThanOrEqual(0);
      expect(q.correctAnswer).toBeLessThan(q.options.length);
    }

    // Letter → index mapping: "A" → 0, "C" → 2, "B" → 1.
    expect(payload[0].correctAnswer).toBe(0);
    expect(payload[1].correctAnswer).toBe(2);
    expect(payload[2].correctAnswer).toBe(1);

    // explanationVideo is the top YouTube result's videoId.
    expect(payload[0].explanationVideo).toBe("vid-123");

    // YouTube query targets the SPECIFIC concept each question teaches:
    // subject + resolved-correct-option text + "tutorial" (NOT the question text).
    // Q0 correct = "Nile", Q1 correct = "Tokyo", Q2 correct = "Africa".
    expect(searchYouTubeMock).toHaveBeenCalledTimes(3);
    const calls = (searchYouTubeMock as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls.every((c) => c[1] === 1)).toBe(true); // maxResults always 1
    expect(calls[0][0]).toBe("Geography Nile tutorial");
    expect(calls[1][0]).toBe("Geography Tokyo tutorial");
    expect(calls[2][0]).toBe("Geography Africa tutorial");
  });

  it("falls back to 3 bank questions when the AI service rejects (funnel not broken)", async () => {
    generateQuizMock.mockRejectedValueOnce(new Error("AI is down"));
    const res = mockRes();
    await getOnboardingSample(reqWith("underwater-basket-weaving"), res);

    expect(res.status).toHaveBeenCalledWith(200);
    const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];

    expect(Array.isArray(payload)).toBe(true);
    expect(payload).toHaveLength(3);

    // Unknown subject → every fallback question comes from the generic bank.
    for (const q of payload) {
      expect(ONBOARDING_SAMPLE_QUESTIONS.generic).toContainEqual(q);
      expect(q.options.length).toBeGreaterThanOrEqual(2);
      expect(q.correctAnswer).toBeGreaterThanOrEqual(0);
      expect(q.correctAnswer).toBeLessThan(q.options.length);
    }
    // Bank fallback must NOT trigger any YouTube call.
    expect(searchYouTubeMock).not.toHaveBeenCalled();
  });

  it("falls back to the subject bank when the AI returns fewer than 3 valid questions", async () => {
    generateQuizMock.mockResolvedValueOnce({
      content: JSON.stringify({ questions: [AI_QUESTIONS[0]] }), // only 1
      model: "gpt-4o-mini",
    });
    const res = mockRes();
    await getOnboardingSample(reqWith("maths"), res);

    expect(res.status).toHaveBeenCalledWith(200);
    const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];

    expect(payload).toHaveLength(3);
    // maths bank has exactly 3 → all three should be maths bank questions.
    const mathsBank = ONBOARDING_SAMPLE_QUESTIONS.bySubject.maths;
    for (const q of payload) {
      expect(mathsBank).toContainEqual(q);
    }
  });

  it("sets explanationVideo = undefined when YouTube is unavailable (still 200, still 3)", async () => {
    searchYouTubeMock.mockResolvedValue({
      videos: [],
      error: "YouTube API key not configured",
    });
    const res = mockRes();
    await getOnboardingSample(reqWith("Geography"), res);

    expect(res.status).toHaveBeenCalledWith(200);
    const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];

    expect(payload).toHaveLength(3);
    for (const q of payload) {
      expect(q).toEqual(
        expect.objectContaining({
          question: expect.any(String),
          correctAnswer: expect.any(Number),
        }),
      );
      expect(q.explanationVideo).toBeUndefined();
    }
  });

  it("normalizes subject whitespace + casing for the returned subject field (topic keeps trimmed original case)", async () => {
    const res = mockRes();
    await getOnboardingSample(reqWith("  MaThS  "), res);

    const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
    for (const q of payload) {
      expect(q.subject).toBe("maths");
    }
    expect(generateQuizMock).toHaveBeenCalledWith(
      expect.objectContaining({ topic: "MaThS" }),
    );
  });
});
