// tests/controllers/onboardingSampleController.spec.ts
import { describe, it, expect, vi } from "vitest";
import type { Request, Response } from "express";

import { getOnboardingSample } from "../../src/controllers/onboardingSampleController";
import { ONBOARDING_SAMPLE_QUESTIONS } from "../../src/data/onboardingSampleQuestions";

function mockRes() {
  return {
    status: vi.fn().mockReturnThis(),
    json: vi.fn(),
  } as unknown as Response;
}

function reqWith(subject?: string): Request {
  return { query: subject === undefined ? {} : { subject } } as unknown as Request;
}

describe("getOnboardingSample controller", () => {
  it("returns 200 with a maths question when ?subject=maths", () => {
    const res = mockRes();
    getOnboardingSample(reqWith("maths"), res);

    expect(res.status).toHaveBeenCalledWith(200);
    const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];

    // Shape contract
    expect(payload).toEqual(
      expect.objectContaining({
        question: expect.any(String),
        options: expect.any(Array),
        correctAnswer: expect.any(Number),
        explanation: expect.any(String),
      }),
    );
    expect(payload.options).toHaveLength(4);

    // Deterministic membership: must be a banked maths question
    expect(payload.subject).toBe("maths");
    expect(ONBOARDING_SAMPLE_QUESTIONS.bySubject.maths).toContainEqual(payload);
    // correctAnswer is a valid index into options
    expect(payload.correctAnswer).toBeGreaterThanOrEqual(0);
    expect(payload.correctAnswer).toBeLessThan(payload.options.length);
  });

  it("falls back to generic for an unknown subject (?subject=underwater-basket-weaving)", () => {
    const res = mockRes();
    getOnboardingSample(reqWith("underwater-basket-weaving"), res);

    expect(res.status).toHaveBeenCalledWith(200);
    const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];

    expect(ONBOARDING_SAMPLE_QUESTIONS.generic).toContainEqual(payload);
    expect(payload.options).toHaveLength(4);
    expect(payload.correctAnswer).toBeGreaterThanOrEqual(0);
    expect(payload.correctAnswer).toBeLessThan(payload.options.length);
  });

  it("does not 500 when subject is missing — returns a generic question", () => {
    const res = mockRes();
    getOnboardingSample(reqWith(undefined), res);

    expect(res.status).toHaveBeenCalledWith(200);
    const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];

    expect(ONBOARDING_SAMPLE_QUESTIONS.generic).toContainEqual(payload);
  });

  it("normalizes subject (whitespace + casing)", () => {
    const res = mockRes();
    getOnboardingSample(reqWith("  MaThS  "), res);

    expect(res.status).toHaveBeenCalledWith(200);
    const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];

    expect(payload.subject).toBe("maths");
    expect(ONBOARDING_SAMPLE_QUESTIONS.bySubject.maths).toContainEqual(payload);
  });
});
