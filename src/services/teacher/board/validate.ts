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
import { buildChemEquation, buildMolecule, ChemError, type ChemEquationRender, type MoleculeRender } from "./chem";
import {
  buildCell,
  buildCircuit,
  buildFlow,
  buildForces,
  buildLens,
  DiagramError,
  FORCE_NAMES,
  PART_TYPES,
  type CellType,
  type CircuitInput,
  type CircuitRender,
  type ForcesRender,
  type LensRender,
} from "./diagram";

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
  /**
   * One cue per line, so each line is written as the teacher says it (like writing a
   * worked solution on the board while explaining it). Lines without their own cue
   * appear with the line before.
   */
  cues: z.array(z.number().int().min(0).max(20)).max(12).optional(),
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

const ChemCmd = z.object({
  op: z.literal("chem"),
  id,
  cue,
  /** "2H2 + O2 -> 2H2O", states allowed: "NaCl(aq)". */
  equation: z.string().min(3).max(200),
  /** Shown unbalanced on purpose, for the student to balance. */
  skeleton: z.boolean().optional(),
});
const MoleculeCmd = z.object({
  op: z.literal("molecule"),
  id,
  cue,
  smiles: z.string().min(1).max(200),
  /** The name to write under it (words only). */
  name: z.string().max(40).optional(),
});
const ForcesCmd = z.object({
  op: z.literal("forces"),
  id,
  cue,
  object: z.enum(["box", "ball"]).optional(),
  surface: z.enum(["none", "floor", "slope"]).optional(),
  angle: z.number().optional(),
  unit: z.string().max(3).optional(),
  forces: z
    .array(
      z.object({
        name: z.enum(FORCE_NAMES as [string, ...string[]]),
        direction: z.union([z.enum(["up", "down", "left", "right", "up_slope", "down_slope", "perpendicular"]), z.number()]),
        size: z.number().optional(),
      }),
    )
    .min(1)
    .max(6),
});
const PartSchema = z.object({
  type: z.enum(PART_TYPES as [string, ...string[]]),
  value: z.number().optional(),
  label: z.string().max(8).optional(),
  closed: z.boolean().optional(),
  across: z.string().max(8).optional(),
});
const CircuitCmd = z.object({
  op: z.literal("circuit"),
  id,
  cue,
  parts: z.array(z.union([PartSchema, z.object({ parallel: z.array(z.array(PartSchema)) })])).min(1).max(10),
});
const LensCmd = z.object({
  op: z.literal("lens"),
  id,
  cue,
  type: z.enum(["converging", "diverging"]),
  focal: z.number(),
  object: z.number(),
  height: z.number().optional(),
  unit: z.string().max(3).optional(),
});
const CellCmd = z.object({
  op: z.literal("cell"),
  id,
  cue,
  type: z.enum(["animal", "plant", "bacterium"]),
  labels: z.array(z.string().max(30)).max(10).optional(),
});
const FlowCmd = z.object({
  op: z.literal("flow"),
  id,
  cue,
  direction: z.enum(["down", "right"]).optional(),
  nodes: z.array(z.object({ id: z.string().max(16), label: z.string().max(60), shape: z.enum(["box", "round", "diamond"]).optional() })).max(12),
  edges: z.array(z.object({ from: z.string().max(16), to: z.string().max(16), label: z.string().max(30).optional() })).max(20),
});

export const BoardCommand = z.discriminatedUnion("op", [
  TextCmd,
  MathCmd,
  PlotCmd,
  GeometryCmd,
  MarkCmd,
  ClearCmd,
  ChemCmd,
  MoleculeCmd,
  ForcesCmd,
  CircuitCmd,
  LensCmd,
  CellCmd,
  FlowCmd,
]);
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
  | ({ kind: "chem"; id: string } & ChemEquationRender)
  | ({ kind: "molecule"; id: string; name?: string } & MoleculeRender)
  | ({ kind: "forces"; id: string } & ForcesRender)
  | ({ kind: "circuit"; id: string } & CircuitRender)
  | ({ kind: "lens"; id: string } & LensRender)
  | { kind: "cell"; id: string; type: CellType; labels: string[] }
  | { kind: "flow"; id: string; mermaid: string }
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
      if (step.kind === "math" && cmd.op === "math" && cmd.cues?.length && step.lines.length > 1) {
        // Written line by line: the whole chain was checked above; each cue adds its line.
        const wordFor = (c: number | undefined) =>
          c !== undefined && cues.has(c) ? Math.min(cues.get(c)!, Math.max(0, wordCount - 1)) : undefined;
        let lineWord = word;
        for (let n = 1; n <= step.lines.length; n++) {
          const w = wordFor(cmd.cues[n - 1]);
          if (w !== undefined) lineWord = Math.max(lineWord, w);
          const last = steps[steps.length - 1];
          const grown = { ...step, lines: step.lines.slice(0, n) };
          // Lines cued on the same word are written together.
          if (n > 1 && last && last.step.kind === "math" && last.step.id === step.id && last.word === lineWord) last.step = grown;
          else steps.push({ word: lineWord, step: grown });
        }
      } else steps.push({ word, step });
    } catch (e) {
      const reason =
        e instanceof MathInputError ||
        e instanceof PlotError ||
        e instanceof GeometryError ||
        e instanceof BoardError ||
        e instanceof ChemError ||
        e instanceof DiagramError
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
    case "chem":
      return { kind: "chem", id: cmd.id, ...buildChemEquation(cmd) };
    case "molecule": {
      const name = cmd.name ? plainText(cmd.name) : undefined;
      return { kind: "molecule", id: cmd.id, ...buildMolecule(cmd), ...(name ? { name } : {}) };
    }
    case "forces":
      return { kind: "forces", id: cmd.id, ...buildForces(cmd as Parameters<typeof buildForces>[0]) };
    case "circuit":
      return { kind: "circuit", id: cmd.id, ...buildCircuit(cmd as unknown as CircuitInput) };
    case "lens":
      return { kind: "lens", id: cmd.id, ...buildLens(cmd) };
    case "cell":
      return { kind: "cell", id: cmd.id, ...buildCell(cmd) };
    case "flow":
      return { kind: "flow", id: cmd.id, ...buildFlow(cmd) };
  }
}
