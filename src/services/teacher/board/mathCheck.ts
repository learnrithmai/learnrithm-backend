/**
 * Checks that a run of working on the board is correct before it is drawn.
 *
 * Numeric, not symbolic: two equations are equivalent when they have the same
 * real solutions (found by dense sampling + bisection), two expressions are
 * equal when they agree at many random points. This catches the mistakes a
 * model actually makes (a dropped sign, 2x = 14 instead of 8, a bad expansion)
 * without needing a full CAS.
 */
import { parseLine, type ParsedLine, MathInputError } from "./mathExpr";

export type StepMode = "equation" | "expression";

export interface StepCheck {
  ok: boolean;
  /** Index of the first wrong line (0-based) when !ok. */
  badLine?: number;
  reason?: string;
  lines?: ParsedLine[];
}

const REL_EPS = 1e-7;

function close(a: number, b: number): boolean {
  const scale = Math.max(1, Math.abs(a), Math.abs(b));
  return Math.abs(a - b) <= REL_EPS * scale;
}

/** Deterministic pseudo-random (so checks are reproducible in tests). */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

/** Sample grid x = sinh(t): dense near 0, reaches ±~11000. */
const GRID: number[] = (() => {
  const out: number[] = [];
  const n = 6000;
  for (let i = 0; i <= n; i++) {
    const t = -10 + (20 * i) / n;
    out.push(Math.sinh(t));
  }
  return out;
})();

function bisect(f: (x: number) => number, a: number, b: number): number {
  let fa = f(a);
  for (let i = 0; i < 80; i++) {
    const m = (a + b) / 2;
    const fm = f(m);
    if (fm === 0) return m;
    if (Math.sign(fm) === Math.sign(fa)) {
      a = m;
      fa = fm;
    } else {
      b = m;
    }
  }
  return (a + b) / 2;
}

/** Golden-section minimise |f| on [a,b] (for touching roots like (x-2)^2). */
function minAbs(f: (x: number) => number, a: number, b: number): number {
  const g = (Math.sqrt(5) - 1) / 2;
  let c = b - g * (b - a);
  let d = a + g * (b - a);
  for (let i = 0; i < 100; i++) {
    if (Math.abs(f(c)) < Math.abs(f(d))) b = d;
    else a = c;
    c = b - g * (b - a);
    d = a + g * (b - a);
  }
  return (a + b) / 2;
}

/** Real roots of f on the grid range. `null` = f is (numerically) zero everywhere. */
export function realRoots(f: (x: number) => number): number[] | null {
  const ys = GRID.map(f);
  const finite = ys.filter((y) => Number.isFinite(y));
  if (finite.length > GRID.length * 0.5 && finite.every((y) => Math.abs(y) < 1e-9)) return null;

  const roots: number[] = [];
  const push = (r: number) => {
    if (!Number.isFinite(r)) return;
    const fr = f(r);
    // Discard sign changes across a pole (1/x) — the value there is not ~0.
    if (!Number.isFinite(fr) || Math.abs(fr) > 1e-6 * Math.max(1, Math.abs(r))) return;
    if (!roots.some((q) => Math.abs(q - r) <= 1e-6 * Math.max(1, Math.abs(r)))) roots.push(r);
  };
  for (let i = 0; i < GRID.length; i++) {
    const y = ys[i];
    if (!Number.isFinite(y)) continue;
    if (y === 0) {
      push(GRID[i]);
      continue;
    }
    const y2 = ys[i + 1];
    if (i + 1 < GRID.length && Number.isFinite(y2) && y2 !== 0 && Math.sign(y) !== Math.sign(y2)) {
      push(bisect(f, GRID[i], GRID[i + 1]));
    }
    // Local minimum of |f| without a sign change → possible double root.
    const y0 = ys[i - 1];
    if (
      i > 0 &&
      i + 1 < GRID.length &&
      Number.isFinite(y0) &&
      Number.isFinite(y2) &&
      Math.sign(y0) === Math.sign(y) &&
      Math.sign(y2) === Math.sign(y) &&
      Math.abs(y) <= Math.abs(y0) &&
      Math.abs(y) <= Math.abs(y2)
    ) {
      const m = minAbs(f, GRID[i - 1], GRID[i + 1]);
      if (Math.abs(f(m)) < 1e-9 * Math.max(1, Math.abs(m))) push(m);
    }
  }
  return roots.sort((a, b) => a - b);
}

function sameRoots(a: number[] | null, b: number[] | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.length !== b.length) return false;
  return a.every((r, i) => Math.abs(r - b[i]) <= 1e-5 * Math.max(1, Math.abs(r)));
}

function residual(line: ParsedLine): (scope: Record<string, number>) => number {
  const l = line.lhs.fn;
  const r = line.rhs!.fn;
  return (s) => l(s) - r(s);
}

/** The variable to solve for: one isolated on the left of the last line, else the first. */
function pickSolveVar(lines: ParsedLine[], vars: string[]): string {
  const last = lines[lines.length - 1];
  if (last.lhs.node.type === "SymbolNode") {
    const n = (last.lhs.node as unknown as { name: string }).name;
    if (vars.includes(n)) return n;
  }
  return vars.includes("x") ? "x" : vars[0];
}

function equationsEquivalent(a: ParsedLine, b: ParsedLine, seed: number): boolean {
  const vars = [...new Set([...a.variables, ...b.variables])].sort();
  const fa = residual(a);
  const fb = residual(b);
  if (vars.length === 0) {
    // Arithmetic: both must simply be true.
    return close(a.lhs.fn({}), a.rhs!.fn({})) && close(b.lhs.fn({}), b.rhs!.fn({}));
  }
  const solveVar = pickSolveVar([a, b], vars);
  const others = vars.filter((v) => v !== solveVar);
  const rand = rng(seed);
  const trials = others.length ? 5 : 1;
  for (let t = 0; t < trials; t++) {
    const scope: Record<string, number> = {};
    for (const o of others) scope[o] = 1 + rand() * 4; // 1..5, avoids 0 and sign traps
    const ra = realRoots((x) => fa({ ...scope, [solveVar]: x }));
    const rb = realRoots((x) => fb({ ...scope, [solveVar]: x }));
    if (!sameRoots(ra, rb)) return false;
  }
  return true;
}

function inequalitiesEquivalent(a: ParsedLine, b: ParsedLine): boolean {
  const vars = [...new Set([...a.variables, ...b.variables])];
  if (vars.length > 1) return false; // one-variable inequalities only
  const v = vars[0] ?? "x";
  const truth = (line: ParsedLine, x: number): boolean | null => {
    const l = line.lhs.fn({ [v]: x });
    const r = line.rhs!.fn({ [v]: x });
    if (!Number.isFinite(l) || !Number.isFinite(r)) return null;
    if (close(l, r)) return line.relation === "<=" || line.relation === ">=" ? true : false;
    switch (line.relation) {
      case "<":
      case "<=":
        return l < r;
      case ">":
      case ">=":
        return l > r;
      default:
        return null;
    }
  };
  for (const x of GRID) {
    const ta = truth(a, x);
    const tb = truth(b, x);
    if (ta !== null && tb !== null && ta !== tb) return false;
  }
  return true;
}

function expressionsEqual(a: ParsedLine, b: ParsedLine, seed: number): boolean {
  const vars = [...new Set([...a.variables, ...b.variables])].sort();
  const rand = rng(seed);
  let agreed = 0;
  for (let t = 0; t < 12; t++) {
    const scope: Record<string, number> = {};
    for (const v of vars) {
      const mag = 0.3 + rand() * 3;
      scope[v] = rand() < 0.3 ? -mag : mag;
    }
    const x = a.lhs.fn(scope);
    const y = b.lhs.fn(scope);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    if (!close(x, y)) return false;
    agreed++;
    if (vars.length === 0) break;
  }
  return agreed >= (vars.length === 0 ? 1 : 4);
}

/**
 * Check a run of working.
 * - "equation": every line is an equation/inequality; each must have the same
 *   solutions as the one before; a single line must be true if it has no variables.
 * - "expression": every line is an expression equal to the first (a "= … = …" chain).
 */
export function checkSteps(rawLines: string[], mode: StepMode): StepCheck {
  if (!Array.isArray(rawLines) || rawLines.length === 0 || rawLines.length > 12) {
    return { ok: false, badLine: 0, reason: "need 1–12 lines" };
  }
  const lines: ParsedLine[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    try {
      const line = parseLine(rawLines[i]);
      if (mode === "equation" && !line.relation) {
        return { ok: false, badLine: i, reason: "expected an equation" };
      }
      if (mode === "expression" && line.relation) {
        return { ok: false, badLine: i, reason: "expected an expression" };
      }
      lines.push(line);
    } catch (e) {
      const reason = e instanceof MathInputError ? e.message : "cannot read";
      return { ok: false, badLine: i, reason };
    }
  }

  if (mode === "equation") {
    // A lone arithmetic claim (e.g. "3 * 4 = 12") must be true.
    const first = lines[0];
    if (first.variables.length === 0 && first.relation === "=" && !close(first.lhs.fn({}), first.rhs!.fn({}))) {
      return { ok: false, badLine: 0, reason: "statement is false" };
    }
    for (let i = 1; i < lines.length; i++) {
      const a = lines[i - 1];
      const b = lines[i];
      const ineq = a.relation !== "=" || b.relation !== "=";
      const ok = ineq ? inequalitiesEquivalent(a, b) : equationsEquivalent(a, b, 17 + i);
      if (!ok) return { ok: false, badLine: i, reason: "does not follow from the line before" };
    }
  } else {
    for (let i = 1; i < lines.length; i++) {
      if (!expressionsEqual(lines[0], lines[i], 31 + i)) {
        return { ok: false, badLine: i, reason: "not equal to the expression above" };
      }
    }
  }
  return { ok: true, lines };
}
