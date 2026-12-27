import { describe, it, expect, vi, beforeEach } from "vitest";

const { streamChatCompletion } = vi.hoisted(() => ({ streamChatCompletion: vi.fn() }));
vi.mock("@/services/openai/openaiService", () => ({ __esModule: true, default: { streamChatCompletion } }));

import { runTeacherTurn, parseModelLine, LineSplitter } from "../brain";
import { billableSeconds, charge, computeAllowance, getAllowance, splitUsage, teacherLimits } from "../access";
import { buildTeacherSystemPrompt, studentTurnText } from "../prompt";

/** Feed the model's reply in awkward chunks, like a real stream. */
function fakeStream(text: string) {
  streamChatCompletion.mockImplementation(async (...args: unknown[]) => {
    const cb = args[1] as { onToken: (t: string) => void; onDone: (f: string, u?: unknown) => void };
    for (let i = 0; i < text.length; i += 7) cb.onToken(text.slice(i, i + 7));
    cb.onDone(text, { prompt_tokens: 3000, completion_tokens: 250 });
  });
}

beforeEach(() => {
  streamChatCompletion.mockReset();
});

describe("runTeacherTurn: speaking before the board steps arrive", () => {
  it("sends a beat's words as soon as they are written, then the same beat with its steps", async () => {
    fakeStream(
      [
        '{"say":"Let us [[1]]solve this.","board":[{"op":"math","id":"m1","cue":1,"lines":["2x + 3 = 11","2x = 8","x = 4"],"cues":[1,1,1]}]}',
        '{"say":"Over to you.","board":[{"op":"math","id":"bad","lines":["2 + 2 = 5"]}]}',
        '{"next":"listen"}',
      ].join("\n"),
    );
    const events: string[] = [];
    const r = await runTeacherTurn({
      system: "s",
      history: [],
      studentText: "hi",
      boardIds: [],
      onSay: (s) => events.push(`say ${s.index} ${s.say}`),
      onBeat: (b) => events.push(`beat ${b.index} ${b.say} steps=${b.steps.length}`),
    });
    expect(events).toEqual(["say 0 Let us solve this.", "beat 0 Let us solve this. steps=1", "say 1 Over to you.", "beat 1 Over to you. steps=0"]);
    expect(r.beats).toHaveLength(2);
  });

  it("keeps words already spoken when the rest of the line turns out broken", async () => {
    fakeStream(['{"say":"Here is the idea.","board":[{"op":"text",', '{"next":"listen"}'].join("\n"));
    const said: string[] = [];
    const beats: string[] = [];
    const r = await runTeacherTurn({ system: "s", history: [], studentText: "hi", boardIds: [], onSay: (s) => said.push(s.say), onBeat: (b) => beats.push(b.say) });
    expect(said).toEqual(["Here is the idea."]);
    expect(beats).toEqual(["Here is the idea."]);
    expect(r.historyText).toContain("Here is the idea.");
    expect(r.next).toBe("listen");
  });
});

describe("runTeacherTurn", () => {
  it("emits each beat as soon as its line completes, with checked board steps", async () => {
    fakeStream(
      [
        '{"say":"Hi Ada! Today we solve equations. [[1]]Look at this one.","board":[{"op":"text","id":"t1","text":"Linear equations","style":"title"},{"op":"math","id":"m1","cue":1,"lines":["2x + 3 = 11"]}]}',
        '{"say":"What should we do first to get two x alone?"}',
        '{"next":"listen"}',
      ].join("\n"),
    );
    const seen: number[] = [];
    const r = await runTeacherTurn({ system: "s", history: [], studentText: "start", boardIds: [], onBeat: (b) => seen.push(b.index) });
    expect(seen).toEqual([0, 1]);
    expect(r.next).toBe("listen");
    expect(r.beats[0].steps.map((s) => s.step.kind)).toEqual(["text", "math"]);
    expect(r.beats[0].steps[1].word).toBe(6);
    expect(r.boardIds).toEqual(["t1", "m1"]);
    expect(r.historyText).toContain("[board: t1 text");
  });

  it("drops a wrong maths step, keeps the speech and reports why", async () => {
    fakeStream(
      '{"say":"So two x is fourteen.","board":[{"op":"math","id":"m2","lines":["2x + 3 = 11","2x = 14"]}]}\n{"next":"listen"}',
    );
    const r = await runTeacherTurn({ system: "s", history: [], studentText: "?", boardIds: [], onBeat: () => {} });
    expect(r.beats[0].steps).toEqual([]);
    expect(r.notes[0]).toMatch(/m2: line 2/);
  });

  it("tolerates code fences, prose lines and the end line", async () => {
    fakeStream('```json\n{"say":"Great work."}\nWell done today!\n{"next":"end","summary":"You solved two equations."}\n```');
    const r = await runTeacherTurn({ system: "s", history: [], studentText: "x", boardIds: [], onBeat: () => {} });
    expect(r.beats.map((b) => b.say)).toEqual(["Great work.", "Well done today!"]);
    expect(r.next).toBe("end");
    expect(r.summary).toBe("You solved two equations.");
  });

  it("lets marks point at things drawn in earlier turns", async () => {
    fakeStream('{"say":"[[1]]This line is right.","board":[{"op":"mark","cue":1,"kind":"tick","target":"m1:1"}]}');
    const r = await runTeacherTurn({ system: "s", history: [], studentText: "x", boardIds: ["m1"], onBeat: () => {} });
    expect(r.beats[0].steps[0].step).toMatchObject({ kind: "mark", target: "m1", line: 1 });
  });
});

describe("line parsing", () => {
  it("splits streamed text into lines", () => {
    const s = new LineSplitter();
    expect(s.push('{"a":1}\n{"b"')).toEqual(['{"a":1}']);
    expect(s.push(":2}\n")).toEqual(['{"b":2}']);
    expect(s.flush()).toEqual([]);
  });
  it("drops broken JSON rather than reading it aloud", () => {
    expect(parseModelLine('{"say":"half')).toBeNull();
  });
});

describe("allowance", () => {
  const usage = { _id: "u", freeUsedSeconds: 0, proMonth: "", proUsedSeconds: 0 };
  const now = Date.UTC(2026, 11, 26);

  it("gives a free taster, Pro minutes and credit minutes", () => {
    const l = teacherLimits();
    const free = computeAllowance(usage, false, 0, now);
    expect(free.totalSeconds).toBe(l.freeMinutes * 60);
    const pro = computeAllowance({ ...usage, freeUsedSeconds: 9999 }, true, 2, now);
    expect(pro.proSecondsLeft).toBe(l.proMonthlyMinutes * 60);
    expect(pro.creditSeconds).toBe(2 * l.minutesPerCredit * 60);
  });

  it("resets Pro minutes in a new month", () => {
    const a = computeAllowance({ ...usage, proMonth: "2026-11", proUsedSeconds: 7200 }, true, 0, now);
    expect(a.proSecondsLeft).toBe(teacherLimits().proMonthlyMinutes * 60);
  });

  it("spends free → Pro → credits and rounds credits up", () => {
    const a = computeAllowance({ ...usage, freeUsedSeconds: 540 }, true, 5, now); // 60 s free left
    const s = splitUsage(60 + 7200 + 200, a);
    expect(s.freeSeconds).toBe(60);
    expect(s.proSeconds).toBe(7200);
    expect(s.creditsCharged).toBe(Math.ceil(200 / (teacherLimits().minutesPerCredit * 60)));
  });

  it("is free for everyone unless TEACHER_FREE_FOR_ALL=false", async () => {
    const user = { id: "u1" } as Parameters<typeof getAllowance>[0];
    const a = await getAllowance(user, now);
    expect(a.free).toBe(true);
    expect(a.totalSeconds).toBeGreaterThanOrEqual(teacherLimits().maxSessionMinutes * 60);
    const billing = await charge(user, "s1", 900, now);
    expect(billing).toEqual({ usedSeconds: 900, freeSeconds: 0, proSeconds: 0, creditsCharged: 0 });
  });

  it("never charges more credits than the student has", () => {
    const a = computeAllowance({ ...usage, freeUsedSeconds: 600 }, false, 1, now);
    expect(splitUsage(3600, a).creditsCharged).toBe(1);
  });

  it("bills from start to the last sign of life, capped, with a grace period", () => {
    const start = 1_000_000;
    expect(billableSeconds({ startedAtMs: start, lastSeenAtMs: start + 10_000, capSeconds: 600 }, start + 12_000)).toBe(0);
    // Tab closed without settling: billed to last heartbeat + 45 s, not to now.
    expect(billableSeconds({ startedAtMs: start, lastSeenAtMs: start + 300_000, capSeconds: 1800 }, start + 3_600_000)).toBe(345);
    expect(billableSeconds({ startedAtMs: start, lastSeenAtMs: start + 900_000, capSeconds: 600 }, start + 900_000)).toBe(600);
  });
});

describe("prompt", () => {
  it("includes the lesson, the board rules and the student's weak areas", () => {
    const p = buildTeacherSystemPrompt({
      mode: "lesson",
      teacherName: "Courtney",
      language: "en",
      studentName: "Ada Obi",
      maxMinutes: 10,
      context: { title: "Linear equations", material: "Solve ax + b = c …", weaknesses: ["negative numbers"] },
    });
    expect(p).toContain("You are Courtney");
    expect(p).toContain("first name is Ada");
    expect(p).toContain('"op":"math"');
    expect(p).toContain("negative numbers");
    expect(p).toContain("Solve ax + b = c");
  });

  it("tells the model about interruptions, failed steps and time", () => {
    const t = studentTurnText({ text: "wait, why?", isFirstTurn: false, interruptedAfter: "so we subtract three", boardNotes: ["m2: line 2"], secondsLeft: 60 });
    expect(t).toContain("interrupted");
    expect(t).toContain("NOT drawn");
    expect(t).toContain("wrap up");
    expect(t).toContain("Student: wait, why?");
  });
});

import { checkHomeworkImage } from "../image";

describe("homework photos", () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]).toString("base64");
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]).toString("base64");

  it("accepts real images and relabels them by their bytes", () => {
    expect(checkHomeworkImage(`data:image/png;base64,${png}`)).toBe(`data:image/png;base64,${png}`);
    expect(checkHomeworkImage(`data:image/webp;base64,${jpeg}`)).toBe(`data:image/jpeg;base64,${jpeg}`);
  });

  it("refuses non-images, other types and oversized files", () => {
    expect(() => checkHomeworkImage(`data:image/png;base64,${Buffer.from("<svg/>").toString("base64")}`)).toThrow();
    expect(() => checkHomeworkImage(`data:image/svg+xml;base64,${png}`)).toThrow();
    expect(() => checkHomeworkImage("https://example.com/a.png")).toThrow();
    const big = Buffer.alloc(4 * 1024 * 1024 + 10, 1);
    big[0] = 0xff; big[1] = 0xd8; big[2] = 0xff;
    expect(() => checkHomeworkImage(`data:image/jpeg;base64,${big.toString("base64")}`)).toThrow(/too large/);
  });

  it("sends the photo to the model with the turn", async () => {
    fakeStream('{"say":"I can see the question."}\n{"next":"listen"}');
    await runTeacherTurn({ system: "s", history: [], studentText: "here", imageDataUrl: `data:image/png;base64,${png}`, boardIds: [], onBeat: () => {} });
    const messages = streamChatCompletion.mock.calls[0][0] as { content: unknown }[];
    expect(JSON.stringify(messages[messages.length - 1].content)).toContain("image_url");
  });

  it("tells the model a photo came with the turn", () => {
    expect(studentTurnText({ text: "", isFirstTurn: true, boardNotes: [], secondsLeft: 600, hasImage: true })).toContain("photo");
  });
});

describe("oral exam result", () => {
  it("reads the score and feedback from the end line", async () => {
    fakeStream('{"say":"That is the end of your exam."}\n{"next":"end","summary":"Good work.","score":3.5,"outOf":5,"feedback":["Q1 right","Q2 revise indices"]}');
    const r = await runTeacherTurn({ system: "s", history: [], studentText: "x", boardIds: [], onBeat: () => {} });
    expect(r.result).toEqual({ score: 3.5, outOf: 5, feedback: ["Q1 right", "Q2 revise indices"] });
  });

  it("ignores an impossible score", () => {
    expect(parseModelLine('{"next":"end","score":7,"outOf":5}')?.result).toBeUndefined();
    expect(parseModelLine('{"next":"end","summary":"x"}')?.result).toBeUndefined();
  });

  it("tells the examiner how to end", () => {
    const p = buildTeacherSystemPrompt({ mode: "exam", teacherName: "C", language: "en", maxMinutes: 15, context: { title: "Oral exam: WAEC", material: "Exam: WAEC" } });
    expect(p).toContain('"score"');
    expect(p).toContain("follow-up");
  });
});
