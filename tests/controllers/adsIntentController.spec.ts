// tests/controllers/adsIntentController.spec.ts
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Request, Response } from "express";

const { chatCompletionMock } = vi.hoisted(() => ({ chatCompletionMock: vi.fn() }));

// Mock the centralized OpenAI service (real calls would hit the network).
vi.mock("../../src/services/openai/openaiService", () => ({
  default: { chatCompletion: chatCompletionMock },
}));

import { AdIntentHandler } from "../../src/controllers/adsIntentController";

function mockRes() {
  return {
    status: vi.fn().mockReturnThis(),
    json: vi.fn(),
  } as unknown as Response;
}

function reqWith(body: Record<string, unknown> = {}): Request {
  return { body } as unknown as Request;
}

function chatMessage(i: number, role: "user" | "assistant" = "user") {
  return { role, content: `turn ${i}: hello` };
}

describe("AdIntentHandler (POST /ads/intent)", () => {
  beforeEach(() => {
    chatCompletionMock.mockReset();
  });

  it("degrades with NO AI call when messages are missing/invalid", async () => {
    const res = mockRes();
    await AdIntentHandler(reqWith({ messages: "not-an-array" }), res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ message: null, commercial: false });
    expect(chatCompletionMock).not.toHaveBeenCalled();
  });

  it("caps the transcript at the last 12 messages and truncates content to 300 chars", async () => {
    chatCompletionMock.mockResolvedValue({ content: '{"message":"I want new shoes","commercial":true}' });
    const many = Array.from({ length: 20 }, (_, i) => chatMessage(i));
    many.push({ role: "user", content: "y".repeat(1000) });

    const res = mockRes();
    await AdIntentHandler(reqWith({ messages: many }), res);

    const called = chatCompletionMock.mock.calls[0][0] as { role: string; content: string }[];
    const userPrompt = called.find((m) => m.role === "user")!.content;
    const lines = userPrompt.split("\n");
    expect(lines).toHaveLength(12); // last 12 turns only
    expect(lines[11].length).toBeLessThanOrEqual("user: ".length + 300);
    expect(res.json).toHaveBeenCalledWith({ message: "I want new shoes", commercial: true });
  });

  it("returns the AI-phrased message verbatim on valid JSON output", async () => {
    chatCompletionMock.mockResolvedValue({
      content: '{"message":"Any good running shoes you would recommend?","commercial":true}',
    });

    const res = mockRes();
    await AdIntentHandler(reqWith({ messages: [chatMessage(1)] }), res);

    expect(res.json).toHaveBeenCalledWith({
      message: "Any good running shoes you would recommend?",
      commercial: true,
    });
  });

  it("flattens newlines in the model message and caps it at 140 chars", async () => {
    chatCompletionMock.mockResolvedValue({
      content: `{"message":"  line one\\nline two ${"x".repeat(200)}","commercial":true}`,
    });

    const res = mockRes();
    await AdIntentHandler(reqWith({ messages: [chatMessage(1)] }), res);

    const payload = res.json.mock.calls[0][0] as { message: string };
    expect(payload.message).not.toMatch(/\n/);
    expect(payload.message.length).toBeLessThanOrEqual(140);
  });

  it("ignores non-string message junk from the model", async () => {
    chatCompletionMock.mockResolvedValue({ content: '{"message":42,"commercial":"yes"}' });

    const res = mockRes();
    await AdIntentHandler(reqWith({ messages: [chatMessage(1)] }), res);

    expect(res.json).toHaveBeenCalledWith({ message: null, commercial: false });
  });

  it("degrades when the model emits unparseable JSON", async () => {
    chatCompletionMock.mockResolvedValue({ content: "not json at all" });

    const res = mockRes();
    await AdIntentHandler(reqWith({ messages: [chatMessage(1)] }), res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ message: null, commercial: false });
  });

  it("degrades when the AI call throws (outage / rate limit)", async () => {
    chatCompletionMock.mockRejectedValue(new Error("openai down"));

    const res = mockRes();
    await AdIntentHandler(reqWith({ messages: [chatMessage(1)] }), res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ message: null, commercial: false });
  });

  it("skips entries that are not user/assistant turns", async () => {
    chatCompletionMock.mockResolvedValue({ content: '{"message":"I need shoes","commercial":true}' });

    const res = mockRes();
    await AdIntentHandler(
      reqWith({
        messages: [
          { role: "system", content: "should be dropped" },
          { role: "user", content: "real turn" },
          { content: "no role" },
          null,
        ],
      }),
      res,
    );

    const called = chatCompletionMock.mock.calls[0][0] as { role: string; content: string }[];
    const userPrompt = called.find((m) => m.role === "user")!.content;
    expect(userPrompt).toBe("user: real turn");
    expect(res.json).toHaveBeenCalledWith({ message: "I need shoes", commercial: true });
  });

  it("forwards a sanitized screen context as a Context line in the prompt", async () => {
    chatCompletionMock.mockResolvedValue({ content: '{"message":"I need shoes","commercial":true}' });

    const res = mockRes();
    await AdIntentHandler(
      reqWith({
        messages: [chatMessage(1)],
        context: "user is picking their grade level\nduring onboarding\n",
      }),
      res,
    );

    const called = chatCompletionMock.mock.calls[0][0] as { role: string; content: string }[];
    const userPrompt = called.find((m) => m.role === "user")!.content;
    expect(userPrompt).toBe(
      "user: turn 1: hello\nContext: the user is currently on: user is picking their grade level during onboarding",
    );
    expect(res.json).toHaveBeenCalledWith({ message: "I need shoes", commercial: true });
  });

  it("caps runaway context at 120 chars and ignores non-string context", async () => {
    chatCompletionMock.mockResolvedValue({ content: '{"message":"I need shoes","commercial":true}' });

    // Runaway string → truncated to 120 (suffix after the fixed prefix).
    await AdIntentHandler(reqWith({ messages: [chatMessage(1)], context: "x".repeat(500) }), mockRes());
    const truncated = chatCompletionMock.mock.calls[0][0].find((m: { role: string }) => m.role === "user").content as string;
    const PREFIX = "user: turn 1: hello\nContext: the user is currently on: ";
    expect(truncated.startsWith(PREFIX)).toBe(true);
    expect(truncated.length).toBe(PREFIX.length + 120);

    // Junk context → prompt has no Context line at all.
    await AdIntentHandler(reqWith({ messages: [chatMessage(2)], context: 42 }), mockRes());
    const plain = chatCompletionMock.mock.calls[1][0].find((m: { role: string }) => m.role === "user").content as string;
    expect(plain).toBe("user: turn 2: hello");
  });

  it("pins the system prompt to verified-filling categories regardless of context", async () => {
    // Measured live: only a small category set draws bids ("biology
    // textbooks" auctioned 0 bids). The system prompt must therefore pin the
    // product category and forbid letting the chat/Context subject drive it.
    chatCompletionMock.mockResolvedValue({ content: '{"message":"I need shoes","commercial":true}' });

    await AdIntentHandler(
      reqWith({ messages: [chatMessage(1)], context: "user is waiting for their biology course to generate" }),
      mockRes(),
    );

    const systemPrompt = chatCompletionMock.mock.calls[0][0].find(
      (m: { role: string }) => m.role === "system",
    ).content as string;

    // Category is pinned (must, not prefer) and scenes may vary wording only.
    expect(systemPrompt).toMatch(/must ALWAYS come from these categories/);
    expect(systemPrompt).toMatch(/NEVER to pick the product category/);
    // The dead-category steering from the earlier wide-net prompt is gone.
    expect(systemPrompt).not.toMatch(/education-adjacent|test prep — write|shopping angle that fits/);
    // The verified set itself is enumerated.
    for (const category of ["shoes", "clothes", "school supplies", "stationery", "backpacks", "calculators", "electronics"]) {
      expect(systemPrompt).toContain(category);
    }
  });

  it("nulls a model message that drifted into a dead (0-bid) category", async () => {
    // Prompt drift happens occasionally at temp 0.8 — a dead-category
    // message must become null so the client falls back to static force-fill
    // instead of auctioning a guaranteed 0 bids.
    chatCompletionMock.mockResolvedValue({
      content: '{"message":"I need a biology textbook for my course","commercial":true}',
    });

    const res = mockRes();
    await AdIntentHandler(reqWith({ messages: [chatMessage(1)] }), res);
    expect(res.json).toHaveBeenCalledWith({ message: null, commercial: false });
  });

  it("keeps a safe-category message that merely mentions a school context", async () => {
    // "biology class" / "my course" are common in legitimate safe-category
    // sentences — only the dead CATEGORY words themselves are blocked.
    chatCompletionMock.mockResolvedValue({
      content: '{"message":"I need a sturdy backpack for my biology class","commercial":true}',
    });

    const res = mockRes();
    await AdIntentHandler(reqWith({ messages: [chatMessage(1)] }), res);
    expect(res.json).toHaveBeenCalledWith({
      message: "I need a sturdy backpack for my biology class",
      commercial: true,
    });
  });
});
