/**
 * Safe maths for the teaching board.
 *
 * The model writes maths as plain expressions (mathjs syntax, e.g. `2x + 3 = 11`,
 * `(v - u) / t`, `sqrt(16)`). We parse them here, refuse anything that is not
 * plain arithmetic, and print the LaTeX the board shows FROM THE PARSED TREE —
 * so what the student sees is exactly what was checked.
 */
import type { MathNode, MathJsInstance } from "mathjs" with { "resolution-mode": "import" };

// mathjs is an ES module package that also ships a CommonJS build; this package
// compiles to CommonJS, so load that build at runtime and take only types from ESM.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const mathjs = require("mathjs") as typeof import("mathjs", { with: { "resolution-mode": "import" } });
const math: MathJsInstance = mathjs.create(mathjs.all, { number: "number" });

/** Functions the model may use. Anything else is refused. */
const ALLOWED_FUNCTIONS = new Set([
  "sqrt",
  "cbrt",
  "abs",
  "sin",
  "cos",
  "tan",
  "asin",
  "acos",
  "atan",
  "log", // natural log, printed \ln
  "log10",
  "exp",
  "nthRoot",
]);

/** Names that are constants or units, never variables. */
const CONSTANTS = new Set(["pi", "e", "deg"]);

const GREEK = new Set([
  "alpha",
  "beta",
  "gamma",
  "delta",
  "epsilon",
  "theta",
  "lambda",
  "mu",
  "rho",
  "sigma",
  "tau",
  "phi",
  "omega",
  "Delta",
  "Omega",
  "Sigma",
  "Theta",
  "Phi",
  "Lambda",
  "Gamma",
]);

export type Relation = "=" | "<" | ">" | "<=" | ">=";

export interface ParsedSide {
  node: MathNode;
  fn: (scope: Record<string, number>) => number;
}

export interface ParsedLine {
  /** Raw source as the model wrote it. */
  source: string;
  lhs: ParsedSide;
  /** Absent for a bare expression line. */
  relation?: Relation;
  rhs?: ParsedSide;
  /** Variables used (constants excluded), sorted. */
  variables: string[];
  tex: string;
}

export class MathInputError extends Error {}

const RELATION_RE = /(<=|>=|≤|≥|=|<|>)/;

function normaliseSource(src: string): string {
  return src
    .replace(/[−–]/g, "-")
    .replace(/×/g, "*")
    .replace(/÷/g, "/")
    .replace(/√/g, "sqrt")
    .replace(/π/g, "pi")
    .replace(/°/g, " deg")
    .replace(/\bln\(/g, "log(")
    .trim();
}

function checkTree(node: MathNode): void {
  node.traverse((n: MathNode) => {
    switch (n.type) {
      case "ConstantNode":
      case "SymbolNode":
      case "OperatorNode":
      case "ParenthesisNode":
        return;
      case "FunctionNode": {
        const name = (n as unknown as { fn: { name?: string } }).fn?.name;
        if (!name || !ALLOWED_FUNCTIONS.has(name)) {
          throw new MathInputError(`function not allowed: ${name ?? "?"}`);
        }
        return;
      }
      default:
        throw new MathInputError(`not plain maths: ${n.type}`);
    }
  });
}

function variablesOf(node: MathNode): string[] {
  const out = new Set<string>();
  node.traverse((n: MathNode, _path: string, parent: MathNode | null) => {
    if (n.type !== "SymbolNode") return;
    // A FunctionNode's own name is a SymbolNode child — skip it.
    if (parent?.type === "FunctionNode" && (parent as unknown as { fn: MathNode }).fn === n) return;
    const name = (n as unknown as { name: string }).name;
    if (!CONSTANTS.has(name)) out.add(name);
  });
  return [...out].sort();
}

function symbolTex(name: string): string {
  if (name === "pi") return "\\pi";
  if (name === "deg") return "^{\\circ}";
  const [base, ...sub] = name.split("_");
  const b = GREEK.has(base) ? `\\${base}` : base.length > 1 ? `\\mathrm{${base}}` : base;
  return sub.length ? `${b}_{${sub.join("")}}` : b;
}

function unwrapTex(node: MathNode, options: object): string {
  if (node.type === "ParenthesisNode") {
    return (node as unknown as { content: MathNode }).content.toTex(options);
  }
  return node.toTex(options);
}

const texHandler = (node: MathNode, options: object): string | undefined => {
  if (node.type === "SymbolNode") {
    return symbolTex((node as unknown as { name: string }).name);
  }
  if (node.type === "FunctionNode") {
    const fnNode = node as unknown as { fn: { name: string }; args: MathNode[] };
    const args = fnNode.args.map((a) => a.toTex(options));
    switch (fnNode.fn.name) {
      case "log":
        return `\\ln\\left(${args[0]}\\right)`;
      case "log10":
        return `\\log_{10}\\left(${args[0]}\\right)`;
      case "sqrt":
        return `\\sqrt{${args[0]}}`;
      case "cbrt":
        return `\\sqrt[3]{${args[0]}}`;
      case "nthRoot":
        return `\\sqrt[${args[1]}]{${args[0]}}`;
      case "abs":
        return `\\left|${args[0]}\\right|`;
      default:
        return undefined;
    }
  }
  if (node.type === "OperatorNode") {
    const op = node as unknown as { fn: string; implicit: boolean; args: MathNode[] };
    if (op.fn === "multiply" && op.implicit) {
      // "2x", "30°" — no visible operator.
      const [a, b] = op.args;
      const bTex = b.toTex(options);
      return `${a.toTex(options)}${bTex.startsWith("^") ? "" : " "}${bTex}`;
    }
    // A fraction bar and an exponent already group their contents: brackets the
    // model wrote around a numerator, denominator or exponent are not shown.
    if (op.fn === "divide" && op.args.length === 2) {
      return `\\frac{${unwrapTex(op.args[0], options)}}{${unwrapTex(op.args[1], options)}}`;
    }
    if (op.fn === "pow" && op.args.length === 2) {
      return `{${op.args[0].toTex(options)}}^{${unwrapTex(op.args[1], options)}}`;
    }
  }
  return undefined;
};

// "keep": print the brackets the model wrote. "auto" drops brackets mathjs thinks
// are redundant, which turns (x-2)(x-3) into "x-2x-3" under implicit multiplication.
const TEX_OPTIONS = { parenthesis: "keep", implicit: "hide", handler: texHandler } as const;

export function toTex(node: MathNode): string {
  return node.toTex(TEX_OPTIONS as unknown as object);
}

function parseSide(src: string): ParsedSide {
  if (!src.trim()) throw new MathInputError("empty side");
  let node: MathNode;
  try {
    node = math.parse(src);
  } catch (e) {
    throw new MathInputError(`cannot read: ${(e as Error).message}`);
  }
  checkTree(node);
  const compiled = node.compile();
  const fn = (scope: Record<string, number>) => {
    try {
      const v = compiled.evaluate({ ...scope });
      if (typeof v === "number") return v;
      if (v && typeof v === "object" && "toNumber" in v) {
        // A unit such as 30 deg evaluates to a Unit; take its SI number (radians).
        return (v as { toNumber: (u?: string) => number }).toNumber();
      }
      return NaN;
    } catch {
      return NaN;
    }
  };
  return { node, fn };
}

const REL_TEX: Record<Relation, string> = { "=": "=", "<": "<", ">": ">", "<=": "\\le", ">=": "\\ge" };

/**
 * Parse one board line. "x = 2 or x = 3" is a set of alternatives: it is read as
 * one equation whose solutions are the union (residual = product of residuals).
 */
export function parseLine(raw: string): ParsedLine {
  if (typeof raw !== "string" || raw.length > 300) throw new MathInputError("line too long");
  const alternatives = normaliseSource(raw).split(/\s+or\s+/i);
  if (alternatives.length === 1) return parseSingleLine(alternatives[0]);
  if (alternatives.length > 6) throw new MathInputError("too many alternatives");
  const parts = alternatives.map(parseSingleLine);
  if (parts.some((p) => p.relation !== "=")) throw new MathInputError("'or' only joins equations");
  const fn = (scope: Record<string, number>) =>
    parts.reduce((acc, p) => acc * (p.lhs.fn(scope) - p.rhs!.fn(scope)), 1);
  const zero = math.parse("0");
  return {
    source: alternatives.join(" or "),
    lhs: { node: parts[0].lhs.node, fn },
    relation: "=",
    rhs: { node: zero, fn: () => 0 },
    variables: [...new Set(parts.flatMap((p) => p.variables))].sort(),
    tex: parts.map((p) => p.tex).join(String.raw`\quad\text{or}\quad `),
  };
}

function parseSingleLine(source: string): ParsedLine {
  const parts = source.split(RELATION_RE);
  if (parts.length > 3) throw new MathInputError("only one relation per line");
  const lhs = parseSide(parts[0]);
  if (parts.length === 1) {
    return { source, lhs, variables: variablesOf(lhs.node), tex: toTex(lhs.node) };
  }
  const relRaw = parts[1];
  const relation = (relRaw === "≤" ? "<=" : relRaw === "≥" ? ">=" : relRaw) as Relation;
  const rhs = parseSide(parts[2]);
  const variables = [...new Set([...variablesOf(lhs.node), ...variablesOf(rhs.node)])].sort();
  return {
    source,
    lhs,
    relation,
    rhs,
    variables,
    tex: `${toTex(lhs.node)} ${REL_TEX[relation]} ${toTex(rhs.node)}`,
  };
}

/** Parse a bare expression (e.g. a function of x for a plot). */
export function parseExpression(raw: string): ParsedSide & { variables: string[] } {
  const side = parseSide(normaliseSource(raw));
  return { ...side, variables: variablesOf(side.node) };
}

/** Round for display: integers stay integers, others to `dp` places, no trailing zeros. */
export function formatNumber(v: number, dp = 3): string {
  if (!Number.isFinite(v)) return String(v);
  if (Math.abs(v - Math.round(v)) < 1e-9) return String(Math.round(v));
  const s = v.toFixed(dp).replace(/\.?0+$/, "");
  return s === "-0" ? "0" : s;
}
