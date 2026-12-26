/**
 * Turns one model "beat" (a sentence to say + board steps) into what the browser
 * plays: speech text with cue marks removed, the word index each board step
 * starts on, and board steps that passed every accuracy check. A step that fails
 * is dropped, never drawn approximately; the reason goes back to the model so the
 * teacher says it instead.
 */
import { z } from "zod";
import { checkSteps } from "./mathCheck";
import { parseLine, MathInputError } from "./mathExpr";
import { buildPlot, PlotError, type PlotRender } from "./plot";
import { buildGeometry, GeometryError, type GeometryRender, type GeoStep } from "./geometry";

const id = z.string().regex(/^[a-z][a-z0-9_-]{0,23}$/i);
const cue = z.number().int().min(0).max(20).optional();

const TextCmd = z.object({
  op: z.literal("text"),
  id,
  cue,
  text: z.string().min(1).max(160),
  style: z.enum(["title", "heading", "note", "label"]).optional(),
});
const MathCmd = z.object({
  op: z.literal("math"),
  id,
  cue,
  lines: z.array(z.string().min(1).max(300)).min(1).max(12),
  mode: z.enum(["equation", "expression"]).optional(),
  /** Short words beside each line ("subtract 3"), optional. */
  notes: z.array(z.string().max(40)).optional(),
});
const PlotCmd = z.object({
  op: z.literal("plot"),
  id,
  cue,
  functions: z.array(z.object({ expr: z.string().min(1).max(200), label: z.string().max(24).optional() })).min(1).max(3),
  x: z.tuple([z.number(), z.number()]).optional(),
  y: z.tuple([z.number(), z.number()]).optional(),
  features: z.array(z.enum(["roots", "y_intercept", "turning_points"])).optional(),
  points: z.array(z.object({ x: z.number(), on: z.number().int().optional(), label: z.string().max(24).optional() })).max(8).optional(),
});
const GeometryCmd = z.object({
  op: z.literal("geometry"),
  id,
  cue,
  steps: z.array(z.record(z.unknown())).min(1).max(30),
  unit: z.string().max(3).optional(),
});
const MarkCmd = z.object({
  op: z.literal("mark"),
  id: id.optional(),
  cue,
  kind: z.enum(["circle", "underline", "arrow", "tick", "cross", "highlight", "box"]),
  /** "<element id>" or "<math id>:<line index>". */
  target: z.string().regex(/^[a-z][a-z0-9_-]{0,23}(:\d{1,2})?$/i),
  note: z.string().max(40).optional(),
});
const ClearCmd = z.object({ op: z.literal("clear"), cue });

export const BoardCommand = z.discriminatedUnion("op", [TextCmd, MathCmd, PlotCmd, GeometryCmd, MarkCmd, ClearCmd]);
export type BoardCommand = z.infer<typeof BoardCommand>;

export const Beat = z.object({
  say: z.string().max(1200),
  board: z.array(z.unknown()).max(8).optional(),
});

/* ---------------- what the browser receives ---------------- */

export type RenderStep =
  | { kind: "text"; id: string; text: string; style: "title" | "heading" | "note" | "label" }
  | { kind: "math"; id: string; lines: { tex: string; note?: string }[]; verified: boolean }
  | ({ kind: "plot"; id: string } & PlotRender)
  | ({ kind: "geometry"; id: string } & GeometryRender)
  | { kind: "mark"; id: string; mark: z.infer<typeof MarkCmd>["kind"]; target: string; line?: number; note?: string }
  | { kind: "clear" };

export interface CuedStep {
  /** Index of the spoken word this step starts on (whitespace-split words of `say`). */
  word: number;
  step: RenderStep;
}

export interface ValidatedBeat {
  say: string;
  steps: CuedStep[];
  dropped: { op: string; id?: string; reason: string }[];
}

const CUE_RE = /\[\[(\d{1,2})\]\]/g;

/** Strip [[n]] marks, returning clean speech and the word index of each mark. */
export function parseCues(say: string): { text: string; cues: Map<number, number> } {
  const cues = new Map<number, number>();
  let out = "";
  let last = 0;
  for (const m of say.matchAll(CUE_RE)) {
    out += say.slice(last, m.index);
    last = m.index! + m[0].length;
    const before = out.trim();
    const wordIndex = before ? before.split(/\s+/).length : 0;
    // A mark glued to the next word ("[[1]]First") starts on that word.
    if (!cues.has(Number(m[1]))) cues.set(Number(m[1]), wordIndex);
  }
  out += say.slice(last);
  return { text: out.replace(/\s+/g, " ").trim(), cues };
}

function plainText(s: string): string {
  // The board's text is plain words; no markup, no stray LaTeX.
  return s.replace(/[<>{}\\$]/g, "").trim();
}

/** Text that states a number-with-operator fact must go through `math`, not `text`. */
const ARITHMETIC_CLAIM = /\d\s*[-+×x*/÷^]\s*\d.*=|=\s*\d+\s*[-+×*/÷^]\s*\d/;

export function validateBeat(raw: unknown, known: Set<string> = new Set()): ValidatedBeat {
  const beat = Beat.parse(raw);
  const { text, cues } = parseCues(beat.say);
  const wordCount = text ? text.split(/\s+/).length : 0;
  const steps: CuedStep[] = [];
  const dropped: ValidatedBeat["dropped"] = [];

  for (const rawCmd of beat.board ?? []) {
    const parsed = BoardCommand.safeParse(rawCmd);
    const opName = (rawCmd as { op?: unknown })?.op;
    if (!parsed.success) {
      dropped.push({ op: typeof opName === "string" ? opName : "?", reason: "not a valid board command" });
      continue;
    }
    const cmd = parsed.data;
    const word = cmd.cue !== undefined && cues.has(cmd.cue) ? Math.min(cues.get(cmd.cue)!, Math.max(0, wordCount - 1)) : 0;
    try {
      const step = toRender(cmd, known);
      if ("id" in step && step.kind !== "mark") known.add(step.id);
      if (step.kind === "clear") known.clear();
      steps.push({ word, step });
    } catch (e) {
      const reason =
        e instanceof MathInputError || e instanceof PlotError || e instanceof GeometryError || e instanceof BoardError
          ? e.message
          : "could not be drawn";
      dropped.push({ op: cmd.op, id: "id" in cmd ? cmd.id : undefined, reason });
    }
  }
  steps.sort((a, b) => a.word - b.word);
  return { say: text, steps, dropped };
}

export class BoardError extends Error {}

function toRender(cmd: BoardCommand, known: Set<string>): RenderStep {
  switch (cmd.op) {
    case "text": {
      const t = plainText(cmd.text);
      if (!t) throw new BoardError("empty text");
      if (ARITHMETIC_CLAIM.test(t)) throw new BoardError("arithmetic must be written with a math step so it can be checked");
      return { kind: "text", id: cmd.id, text: t, style: cmd.style ?? "note" };
    }
    case "math": {
      const notes = (cmd.notes ?? []).map((n) => plainText(n).slice(0, 40));
      if (cmd.lines.length === 1 && !cmd.mode) {
        // A single line: an equation with no letters must be true; otherwise it is notation.
        const line = parseLine(cmd.lines[0]);
        if (line.relation && line.variables.length === 0) {
          const check = checkSteps(cmd.lines, "equation");
          if (!check.ok) throw new BoardError(`line ${(check.badLine ?? 0) + 1}: ${check.reason}`);
        }
        return { kind: "math", id: cmd.id, lines: [{ tex: line.tex, note: notes[0] || undefined }], verified: true };
      }
      const mode = cmd.mode ?? (cmd.lines[0].match(/=|<|>|≤|≥/) ? "equation" : "expression");
      const check = checkSteps(cmd.lines, mode);
      if (!check.ok) throw new BoardError(`line ${(check.badLine ?? 0) + 1}: ${check.reason}`);
      return {
        kind: "math",
        id: cmd.id,
        verified: true,
        lines: check.lines!.map((l, i) => ({
          tex: mode === "expression" && i > 0 ? `= ${l.tex}` : l.tex,
          note: notes[i] || undefined,
        })),
      };
    }
    case "plot":
      return { kind: "plot", id: cmd.id, ...buildPlot(cmd) };
    case "geometry":
      return { kind: "geometry", id: cmd.id, ...buildGeometry({ steps: cmd.steps as GeoStep[], unit: cmd.unit }) };
    case "mark": {
      const [target, line] = cmd.target.split(":");
      if (!known.has(target)) throw new BoardError(`nothing called ${target} on the board`);
      return {
        kind: "mark",
        id: cmd.id ?? `mk-${target}-${line ?? "all"}`,
        mark: cmd.kind,
        target,
        line: line !== undefined ? Number(line) : undefined,
        note: cmd.note ? plainText(cmd.note) : undefined,
      };
    }
    case "clear":
      return { kind: "clear" };
  }
}
