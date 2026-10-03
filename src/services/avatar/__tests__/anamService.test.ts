import { describe, it, expect } from "vitest";
import { buildTutorSystemPrompt, TUTOR_INITIAL_MESSAGE, trimTheory } from "../anamService";

const lesson = {
  id: "lesson-0-1",
  title: "Introduction to Vectors",
  content: "# Vectors\nA vector has magnitude and direction…".repeat(400),
  objective: "Add and subtract vectors graphically",
  concepts: ["vector", "magnitude", "direction"],
  keyTakeaways: ["Vectors combine both magnitude and direction", "Use tip-to-tail for addition"],
};

const learner = {
  teachingHint: "Student struggles with abstraction — use concrete examples.",
  strengths: [{ concept: "algebra" }],
  weaknesses: [{ concept: "geometry proofs" }],
};

describe("trimTheory", () => {
  it("caps theory at the word budget and never drops the whole text for short lessons", () => {
    const trimmed = trimTheory("one two three", 2500);
    expect(trimmed).toBe("one two three");
  });
  it("truncates very long theory to the budget", () => {
    const trimmed = trimTheory(lesson.content, 2500);
    expect(trimmed.split(/\s+/).length).toBeLessThanOrEqual(2501);
    expect(trimmed.endsWith("…")).toBe(true);
  });
});

describe("buildTutorSystemPrompt", () => {
  const prompt = buildTutorSystemPrompt({
    lesson,
    courseMeta: { subject: "Mathematics", educationLevel: "Senior Secondary", country: "Nigeria" },
    learnerContext: learner,
  });

  it("embeds the lesson title and trimmed theory", () => {
    expect(prompt).toContain("Introduction to Vectors");
    expect(prompt).toContain("magnitude and direction");
  });
  it("embeds objective, concepts and takeaways", () => {
    expect(prompt).toContain("Add and subtract vectors graphically");
    expect(prompt).toContain("vector");
    expect(prompt).toContain("tip-to-tail");
  });
  it("embeds the learner context and course meta", () => {
    expect(prompt).toContain("concrete examples");
    expect(prompt).toContain("Senior Secondary");
    expect(prompt).toContain("Nigeria");
  });
  it("states the tutoring rules", () => {
    expect(prompt.toLowerCase()).toContain("do not read the lesson aloud");
    expect(prompt.toLowerCase()).toContain("check understanding");
  });
});

describe("buildTutorSystemPrompt (personalization + pacing)", () => {
  const personalized = buildTutorSystemPrompt({
    lesson,
    studentName: "Peter",
    sessionMinutes: 4,
  });

  it("names the student and instructs natural name use", () => {
    expect(personalized).toContain("You are teaching Peter.");
    expect(personalized).toContain("Use their name naturally");
  });
  it("tells her the session budget so she paces the lesson", () => {
    expect(personalized).toContain("runs about 4 minutes");
  });
  it("closes with retrieval practice (student summarizes one thing learned)", () => {
    expect(personalized).toContain("ONE thing they learned");
  });
  it("keeps the QA-review teaching rules (open questions, wait time, misconception diagnosis)", () => {
    expect(personalized).toContain("Never ask");
    expect(personalized).toContain("STOP and wait");
    expect(personalized).toContain("explain their thinking");
  });
});

describe("TUTOR_INITIAL_MESSAGE", () => {
  it("greets the student BY NAME with the lesson title", () => {
    expect(TUTOR_INITIAL_MESSAGE("Introduction to Vectors", "Peter"))
      .toBe("Hi Peter! I'm Olivia, your teacher. Today we're working on Introduction to Vectors. Ready? Let's start!");
  });
  it("omits the name slot cleanly when no name is known", () => {
    expect(TUTOR_INITIAL_MESSAGE("Introduction to Vectors")).toContain("Hi! I'm Olivia");
  });
  it("greets with the lesson title (legacy assertion)", () => {
    expect(TUTOR_INITIAL_MESSAGE(lesson.title)).toContain("Introduction to Vectors");
  });
});

import { vi, beforeEach, afterEach } from "vitest";
import { mintTutorSessionToken, resetPersonaCacheForTests } from "../anamService";

// Env + fetch stubs live in beforeEach/afterEach — `vi.unstubAllGlobals()` inside
// a test would ALSO undo the ANAM_API_KEY env stub for the next test.
describe("mintTutorSessionToken", () => {
  beforeEach(() => {
    vi.stubEnv("ANAM_API_KEY", "test-anam-key");
    // Default every test to the stock ephemeral persona — the dev env file
    // carries a real ANAM_TUTOR_PERSONA_ID which must not leak into tests
    // (the persona tests below override this stub themselves).
    vi.stubEnv("ANAM_TUTOR_PERSONA_ID", "");
    // The persona fetch cache would otherwise leak between cases.
    resetPersonaCacheForTests();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("POSTs the expected body with a portrait cara-4 persona and credit-capped duration", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ sessionToken: "jwt-abc" }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const token = await mintTutorSessionToken({
      systemPrompt: "PROMPT",
      initialMessage: "HELLO",
      reservedCredits: 4,
    });

    expect(token).toBe("jwt-abc");
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.anam.ai/v1/auth/session-token");
    expect(init.headers.Authorization).toBe("Bearer test-anam-key");
    const body = JSON.parse(init.body);
    // Explicitly unset — .env.development.local now carries a real persona id
    // (which would leak through vitest's env if loaded) and this test pins the
    // stock ephemeral fallback.
    expect(body.personaConfig.personaId).toBeUndefined();
    expect(body.personaConfig.avatarModel).toBe("cara-4");
    // llmId is REQUIRED — without it Anam silently mints a "legacy" token
    // (HTTP 200) that the streaming gateway rejects at connect
    // ("LEGACY SESSION TOKENS ARE NO LONGER SUPPORTED"), live 2026-10-02.
    expect(body.personaConfig.llmId).toBe("a7cf662c-2ace-4de1-a21e-ef0fbf144bb7");
    expect(body.personaConfig.systemPrompt).toBe("PROMPT");
    expect(body.personaConfig.initialMessage).toBe("HELLO");
    expect(body.sessionOptions).toEqual({
      videoWidth: 768,
      videoHeight: 1152,
      // 'high' pins the highest bitrate — 'auto' started low on mobile
      // networks and the tutor looked low-res on device (2026-10-02).
      videoQuality: "high",
      maxSessionLengthSeconds: 240,
    });
  });

  it("mixes the published Lab persona's custom avatar/voice into an EPHEMERER config with our lesson prompt", async () => {
    vi.stubEnv("ANAM_TUTOR_PERSONA_ID", "9e7ada39-bf3a-4386-9189-03003e08d6ba");
    const fetchMock = vi
      .fn()
      // call 1: GET /v1/personas/{id} — the published persona (avatar/voice nested objects)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          id: "9e7ada39-bf3a-4386-9189-03003e08d6ba",
          name: "Olivia",
          avatarModel: "cara-4",
          avatar: { id: "cf437b5e-5bcb-481a-937f-b4f16560a152" },
          voice: { id: "90a1acd3-4fc0-11f1-84b0-52bacf74fa75" },
          llmId: "a7cf662c-2ace-4de1-a21e-ef0fbf144bb7",
        }),
      })
      // call 2: POST session-token
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ sessionToken: "jwt-persona" }),
      });
    vi.stubGlobal("fetch", fetchMock);

    const token = await mintTutorSessionToken({
      systemPrompt: "LESSON PROMPT",
      initialMessage: "GREETING",
      reservedCredits: 2,
    });

    expect(token).toBe("jwt-persona");
    const [personaUrl] = fetchMock.mock.calls[0];
    expect(personaUrl).toBe("https://api.anam.ai/v1/personas/9e7ada39-bf3a-4386-9189-03003e08d6ba");
    const [, init] = fetchMock.mock.calls[1];
    const body = JSON.parse(init.body);
    // EPHEMERAL shape (NOT personaId): personaId is a standalone schema branch
    // that SILENTLY IGNORES systemPrompt — the tutor had no lesson context
    // until this was switched to an ephemeral mix (live 2026-10-02).
    expect(body.personaConfig).toEqual({
      name: "Olivia",
      avatarId: "cf437b5e-5bcb-481a-937f-b4f16560a152",
      avatarModel: "cara-4",
      voiceId: "90a1acd3-4fc0-11f1-84b0-52bacf74fa75",
      llmId: "a7cf662c-2ace-4de1-a21e-ef0fbf144bb7",
      systemPrompt: "LESSON PROMPT",
      initialMessage: "GREETING",
      // Anam's inactivity auto-end (60s silence default) killed a live
      // lesson — the mint pins a 5-minute silence window instead.
      voiceDetectionOptions: { silenceBeforeSessionEndSeconds: 300 },
    });
    expect(body.sessionOptions.maxSessionLengthSeconds).toBe(120);
  });

  it("falls back to personaId-only when the personas API is unreachable (session works, generic brain)", async () => {
    vi.stubEnv("ANAM_TUTOR_PERSONA_ID", "9e7ada39-bf3a-4386-9189-03003e08d6ba");
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({}) }) // personas GET down
      .mockResolvedValueOnce({ ok: true, json: async () => ({ sessionToken: "jwt-fallback" }) });
    vi.stubGlobal("fetch", fetchMock);

    const token = await mintTutorSessionToken({
      systemPrompt: "PROMPT",
      initialMessage: "HELLO",
      reservedCredits: 1,
    });

    expect(token).toBe("jwt-fallback");
    const [, init] = fetchMock.mock.calls[1];
    const body = JSON.parse(init.body);
    expect(body.personaConfig).toEqual({ personaId: "9e7ada39-bf3a-4386-9189-03003e08d6ba" });
  });

  it("throws a typed error when Anam rejects", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: false,
      status: 429,
      json: async () => ({ message: "Concurrent session limit reached" }),
    }));
    await expect(mintTutorSessionToken({ systemPrompt: "P", initialMessage: "I", reservedCredits: 1 }))
      .rejects.toThrow(/Anam session-token failed \(429\)/);
  });

  it("includes clientLabel (top level) when sessionId is passed, omits it otherwise", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ sessionToken: "jwt-abc" }),
    });
    vi.stubGlobal("fetch", fetchMock);

    await mintTutorSessionToken({ systemPrompt: "P", initialMessage: "I", reservedCredits: 2, sessionId: "sess-uuid-1" });
    await mintTutorSessionToken({ systemPrompt: "P", initialMessage: "I", reservedCredits: 2 });

    const withLabel = JSON.parse(fetchMock.mock.calls[0][1].body);
    const withoutLabel = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(withLabel.clientLabel).toBe("sess-uuid-1");
    expect("clientLabel" in withoutLabel).toBe(false);
  });
});
