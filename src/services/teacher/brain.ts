/**
 * One teacher turn: stream the model's reply, cut it into beats as each JSON
 * line completes, check every board step (board/validate.ts) and hand each beat
 * on immediately — so the browser starts speaking the first sentence while the
 * model is still writing the rest.
 */
import openAIService from "@/services/openai/openaiService";
import { tutorModel } from "@/services/developerApi/config";
import { parseCues, validateBeat, type CuedStep } from "./board/validate";
import type { TeacherMessage } from "./teacherStore";

export type TeacherNext = "listen" | "continue" | "end";

export interface TeacherBeatOut {
  index: number;
  say: string;
  steps: CuedStep[];
}

export interface TurnResult {
  beats: TeacherBeatOut[];
  next: TeacherNext;
  summary: string | null;
  /** Oral exam only: the examiner's score and written feedback (on the end line). */
  result: ExamResult | null;
  /** Board ids after this turn. */
  boardIds: string[];
  /** Why steps were not drawn (fed back to the model next turn). */
  notes: string[];
  /** The assistant message to keep in history (what was said, plus what was drawn). */
  historyText: string;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

const MAX_BEATS = 5;

/** Splits a stream of text into complete lines. */
export class LineSplitter {
  private buf = "";
  push(chunk: string): string[] {
    this.buf += chunk;
    const parts = this.buf.split("\n");
    this.buf = parts.pop() ?? "";
    return parts;
  }
  /** The line being written right now (not yet ended by a newline). */
  peek(): string {
    return this.buf;
  }
  flush(): string[] {
    const rest = this.buf;
    this.buf = "";
    return rest.trim() ? [rest] : [];
  }
}

/** Read one model line: a beat, a "next" control line, or stray prose (spoken as-is). */
export interface ExamResult {
  score: number;
  outOf: number;
  feedback: string[];
}

function readExamResult(obj: Record<string, unknown>): ExamResult | undefined {
  const score = Number(obj.score);
  const outOf = Number(obj.outOf ?? obj.out_of);
  if (!Number.isFinite(score) || !Number.isFinite(outOf) || outOf <= 0 || outOf > 50 || score < 0 || score > outOf) return undefined;
  const feedback = Array.isArray(obj.feedback)
    ? obj.feedback.filter((f): f is string => typeof f === "string").map((f) => f.slice(0, 300)).slice(0, 8)
    : [];
  return { score: Math.round(score * 2) / 2, outOf: Math.round(outOf), feedback };
}

export function parseModelLine(line: string): { beat?: unknown; next?: TeacherNext; summary?: string; result?: ExamResult } | null {
  const t = line.trim().replace(/^```(json)?$/i, "").trim();
  if (!t || t === "```") return null;
  if (t.startsWith("{")) {
    try {
      const obj = JSON.parse(t) as Record<string, unknown>;
      if (typeof obj.next === "string") {
        const next = obj.next === "end" ? "end" : obj.next === "continue" ? "continue" : "listen";
        return { next, summary: typeof obj.summary === "string" ? obj.summary : undefined, result: next === "end" ? readExamResult(obj) : undefined };
      }
      if (typeof obj.say === "string" || Array.isArray(obj.board)) return { beat: { say: obj.say ?? "", board: obj.board } };
      return null;
    } catch {
      return null; // a broken JSON line is dropped rather than read aloud
    }
  }
  // Plain words the model wrote outside the format: speak them, without markdown.
  const spoken = t.replace(/[*_#`>|]/g, "").trim();
  return spoken ? { beat: { say: spoken } } : null;
}

/**
 * The spoken words of a beat whose line is still being written: `{"say":"…"` with its
 * closing quote already streamed. Lets the voice start before the board steps arrive.
 */
const EARLY_SAY = /^\s*\{\s*"say"\s*:\s*"((?:[^"\\]|\\.)*)"/;
export function earlySay(partialLine: string): string | null {
  const m = partialLine.match(EARLY_SAY);
  if (!m) return null;
  try {
    return JSON.parse(`"${m[1]}"`) as string;
  } catch {
    return null;
  }
}

export async function runTeacherTurn(input: {
  system: string;
  history: TeacherMessage[];
  studentText: string;
  /** data: URL of a photo (homework mode). */
  imageDataUrl?: string | null;
  boardIds: string[];
  onBeat: (beat: TeacherBeatOut) => void;
  /**
   * A beat's words, sent as soon as they are written and before its board steps,
   * so speech starts sooner. The same beat (same index) follows on onBeat with its steps.
   */
  onSay?: (say: { index: number; say: string }) => void;
  signal?: AbortSignal;
}): Promise<TurnResult> {
  const known = new Set(input.boardIds);
  const beats: TeacherBeatOut[] = [];
  const notes: string[] = [];
  let next = "listen" as TeacherNext; // set from inside the stream callback
  let summary = null as string | null;
  let result = null as ExamResult | null;
  const splitter = new LineSplitter();
  let usage: TurnResult["usage"];

  /** Words already sent early for the line being written (index = beats.length). */
  let announced: string | null = null;
  const announce = () => {
    if (!input.onSay || announced !== null || beats.length >= MAX_BEATS || input.signal?.aborted) return;
    const raw = earlySay(splitter.peek());
    if (raw === null) return;
    const text = parseCues(raw).text;
    if (!text) return;
    announced = text;
    input.onSay({ index: beats.length, say: text });
  };

  const handleLine = (line: string) => {
    const early = announced;
    announced = null;
    if (beats.length >= MAX_BEATS || input.signal?.aborted) return;
    const parsed = parseModelLine(line);
    if (!parsed || parsed.next) {
      // Its words were already spoken: keep the beat, without board steps.
      if (early) {
        const beat = { index: beats.length, say: early, steps: [] };
        beats.push(beat);
        input.onBeat(beat);
        notes.push("a beat's board steps were not in the right format");
      }
      if (!parsed) return;
    }
    if (parsed.next) {
      next = parsed.next;
      if (parsed.summary) summary = parsed.summary.slice(0, 600);
      if (parsed.result) result = parsed.result;
      return;
    }
    try {
      const v = validateBeat(parsed.beat, known);
      for (const d of v.dropped) notes.push(`${d.op}${d.id ? ` ${d.id}` : ""}: ${d.reason}`);
      if (!v.say && v.steps.length === 0) return;
      const beat = { index: beats.length, say: early ?? v.say, steps: v.steps };
      beats.push(beat);
      input.onBeat(beat);
    } catch {
      if (early) {
        const beat = { index: beats.length, say: early, steps: [] };
        beats.push(beat);
        input.onBeat(beat);
      }
      notes.push("a beat was not in the right format");
    }
  };

  const userContent = input.imageDataUrl
    ? ([
        { type: "text", text: input.studentText },
        { type: "image_url", image_url: { url: input.imageDataUrl } },
      ] as never)
    : input.studentText;

  await new Promise<void>((resolve, reject) => {
    void openAIService.streamChatCompletion(
      [
        { role: "system", content: input.system },
        ...input.history.map((m) => ({ role: m.role, content: m.content })),
        { role: "user", content: userContent },
      ],
      {
        onToken: (t: string) => {
          for (const line of splitter.push(t)) handleLine(line);
          announce();
        },
        onDone: (_full: string, u?: TurnResult["usage"]) => {
          for (const line of splitter.flush()) handleLine(line);
          usage = u;
          resolve();
        },
        onError: (e: unknown) => reject(e instanceof Error ? e : new Error(String(e))),
      },
      { feature: "ai_teacher", model: tutorModel(), temperature: 0.6, maxTokens: 1400, includeUsage: true },
    );
  });

  const drawn = beats.flatMap((b) => b.steps.map((s) => s.step)).filter((s) => s.kind !== "mark" && s.kind !== "clear");
  const historyText =
    beats.map((b) => b.say).join(" ") +
    (drawn.length ? ` [board: ${drawn.map((s) => describeStep(s)).join("; ")}]` : "") +
    (next === "end" ? " [class ended]" : "");

  return { beats, next, summary, result, boardIds: [...known], notes, historyText, usage };
}

function describeStep(s: CuedStep["step"]): string {
  switch (s.kind) {
    case "text":
      return `${s.id} text "${s.text}"`;
    case "math":
      return `${s.id} math ${s.lines.length} line(s)`;
    case "plot":
      return `${s.id} plot ${s.curves.map((c) => c.tex).join(", ")}`;
    case "geometry":
      return `${s.id} figure ${s.points.map((p) => p.name).join("")}`;
    default:
      return s.kind;
  }
}
