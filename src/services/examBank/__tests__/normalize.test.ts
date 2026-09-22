/**
 * Unit tests for the exam-bank canonical normalizer — the shared validation
 * path every ingest source funnels through before touching the DB.
 */
import { describe, expect, it } from "vitest";
import {
  hashQuestion,
  toCanonicalQuestion,
  type CanonicalQuestion,
} from "@/services/examBank/normalize";

describe("toCanonicalQuestion", () => {
  it("accepts a happy-path MCQ and normalizes whitespace", () => {
    const result = toCanonicalQuestion({
      question: "  What is   the value of\n\n2 + 2?  ",
      options: [" 3 ", "4", "5\t", "6"],
      correctAnswer: "4",
      explanation: "  Two plus two   equals four. ",
    });
    expect(result).toEqual({
      ok: true,
      value: {
        question: "What is the value of 2 + 2?",
        options: ["3", "4", "5", "6"],
        correctAnswer: "4",
        explanation: "Two plus two equals four.",
      },
    });
  });

  it("defaults difficulty to undefined (callers apply their own default)", () => {
    const result = toCanonicalQuestion({
      question: "Pick one",
      options: ["a", "b"],
      correctAnswer: "a",
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.difficulty).toBeUndefined();
  });

  it("maps a letter correctOption ('A'/'a') onto the matching option", () => {
    for (const letter of ["A", "a"] as const) {
      const result = toCanonicalQuestion({
        question: "Which?",
        options: ["alpha", "beta", "gamma", "delta"],
        correctOption: letter,
      });
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.value.correctAnswer).toBe("alpha");
    }
  });

  it("maps a 0-based numeric correctOption onto the matching option", () => {
    const result = toCanonicalQuestion({
      question: "Which?",
      options: ["alpha", "beta", "gamma"],
      correctOption: 2,
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.correctAnswer).toBe("gamma");
  });

  it("rejects fewer than 2 options", () => {
    const result = toCanonicalQuestion({
      question: "Only one?",
      options: ["42"],
      correctAnswer: "42",
    });
    expect(result).toEqual({ ok: false, error: expect.stringMatching(/2–6/) });
  });

  it("rejects more than 6 options", () => {
    const result = toCanonicalQuestion({
      question: "Too many?",
      options: ["1", "2", "3", "4", "5", "6", "7"],
      correctAnswer: "1",
    });
    expect(result).toEqual({ ok: false, error: expect.stringMatching(/2–6/) });
  });

  it("rejects a correctAnswer that matches no option", () => {
    const result = toCanonicalQuestion({
      question: "Which?",
      options: ["alpha", "beta"],
      correctAnswer: "alphа", // near-miss on purpose
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/does not exactly match any option/i);
  });

  it("rejects an out-of-range correctOption letter/index", () => {
    const letter = toCanonicalQuestion({
      question: "Which?",
      options: ["alpha", "beta"],
      correctOption: "E",
    });
    expect(letter.ok).toBe(false);

    const index = toCanonicalQuestion({
      question: "Which?",
      options: ["alpha", "beta"],
      correctOption: 5,
    });
    expect(index.ok).toBe(false);
  });

  it("rejects duplicate options", () => {
    const result = toCanonicalQuestion({
      question: "Trick question?",
      options: ["same", "same", "other"],
      correctAnswer: "same",
    });
    expect(result).toEqual({ ok: false, error: expect.stringMatching(/not unique/i) });
  });

  it("rejects empty questions and empty options after cleaning", () => {
    expect(toCanonicalQuestion({ question: "   ", options: ["a", "b"], correctAnswer: "a" }).ok).toBe(false);
    expect(toCanonicalQuestion({ question: "Q?", options: ["a", "  "], correctAnswer: "a" }).ok).toBe(false);
    expect(toCanonicalQuestion(null).ok).toBe(false);
    expect(toCanonicalQuestion("not an object").ok).toBe(false);
    expect(toCanonicalQuestion({ options: ["a", "b"], correctAnswer: "a" }).ok).toBe(false);
  });

  it("rejects invalid difficulty values but accepts the three legal ones", () => {
    expect(
      toCanonicalQuestion({ question: "Q?", options: ["a", "b"], correctAnswer: "a", difficulty: "impossible" }).ok
    ).toBe(false);
    for (const difficulty of ["easy", "medium", "hard"] as const) {
      const result = toCanonicalQuestion({
        question: "Q?",
        options: ["a", "b"],
        correctAnswer: "a",
        difficulty,
      });
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.value.difficulty).toBe(difficulty);
    }
  });

  it("keeps optional imageUrl and drops an empty explanation", () => {
    const result = toCanonicalQuestion({
      question: "Q?",
      options: ["a", "b"],
      correctAnswer: "a",
      explanation: "   ",
      imageUrl: " https://cdn.example.com/q1.png ",
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.explanation).toBeUndefined();
      expect(result.value.imageUrl).toBe("https://cdn.example.com/q1.png");
    }
  });

  it("matches correctAnswer after whitespace cleaning", () => {
    const result = toCanonicalQuestion({
      question: "Q?",
      options: ["New\nYork", "Paris"],
      correctAnswer: " New   York ",
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.correctAnswer).toBe("New York");
  });
});

describe("hashQuestion", () => {
  const base: CanonicalQuestion = {
    question: "Which number is prime?",
    options: ["7", "9", "15"],
    correctAnswer: "7",
  };

  it("is stable across option reordering", () => {
    const reordered: CanonicalQuestion = { ...base, options: ["15", "7", "9"] };
    expect(hashQuestion(reordered)).toBe(hashQuestion(base));
  });

  it("is stable across casing differences (lowercased material)", () => {
    const upper: CanonicalQuestion = {
      question: "WHICH NUMBER IS PRIME?",
      options: ["7", "9", "15"],
      correctAnswer: "7",
    };
    expect(hashQuestion(upper)).toBe(hashQuestion(base));
  });

  it("ignores the correct answer (same stem+options ⇒ same hash)", () => {
    const rekeyed: CanonicalQuestion = { ...base, correctAnswer: "9" };
    expect(hashQuestion(rekeyed)).toBe(hashQuestion(base));
  });

  it("changes when the question text changes", () => {
    const other: CanonicalQuestion = { ...base, question: "Which number is even?" };
    expect(hashQuestion(other)).not.toBe(hashQuestion(base));
  });

  it("changes when the option set changes", () => {
    const other: CanonicalQuestion = { ...base, options: ["7", "9", "21"] };
    expect(hashQuestion(other)).not.toBe(hashQuestion(base));
  });

  it("produces a 64-char sha256 hex digest", () => {
    expect(hashQuestion(base)).toMatch(/^[0-9a-f]{64}$/);
  });
});
