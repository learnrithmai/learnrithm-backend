/**
 * Deterministic arithmetic verification for AI-generated assignment questions.
 *
 * Why: the 2026-10-16 Z.ai GLM-4.7-FlashX probe produced wrong answers on
 * different-denominator addition in 2/20 questions ("1/3 + 2/9 = 3/6") with
 * schema-valid output — zod cannot catch wrong math. This module re-computes
 * simple a/b ± c/d expressions with exact BigInt rationals and flags any
 * question whose correctAnswer disagrees. Wrong answers fail generation so the
 * existing retry loop re-prompts.
 *
 * Scope (deliberate): only direct +- expressions embedded in the prompt.
 * Word problems, multiplication, and conceptual questions are "uncheckable"
 * and pass through — a wrong answer there still needs human/teacher review.
 */
import type { GeneratedAdaptiveAssignment } from './adaptiveTypes';

type Fraction = { n: bigint; d: bigint };

function parseFrac(s: string): Fraction | null {
  const m = s.match(/^(-?\d+)\s*\/\s*(\d+)$/);
  if (m) {
    const n = BigInt(m[1]);
    const d = BigInt(m[2]);
    return d === 0n ? null : { n, d };
  }
  if (/^-?\d+$/.test(s)) return { n: BigInt(s), d: 1n };
  return null;
}

function reduce(f: Fraction): Fraction {
  const g = (x: bigint, y: bigint): bigint => (y === 0n ? (x < 0n ? -x : x) : g(y, x % y));
  const div = g(f.n < 0n ? -f.n : f.n, f.d);
  return { n: f.n / div, d: f.d / div };
}

function fracToString(f: Fraction): string {
  const r = reduce(f);
  return r.d === 1n ? r.n.toString() : `${r.n}/${r.d}`;
}

/** Extract an "a/b (+|-|and) c/d" expression; "and" counts as + (common phrasing). */
function extractExpression(prompt: string): { a: Fraction; op: '+' | '-'; b: Fraction } | null {
  const m = prompt.match(/(\d+)\s*\/\s*(\d+)\s*(\+|−|–|-|\band\b)\s*(\d+)\s*\/\s*(\d+)/);
  if (!m) return null;
  const op = m[3] === '-' || m[3] === '−' || m[3] === '–' ? '-' : '+';
  const a = parseFrac(`${m[1]}/${m[2]}`);
  const b = parseFrac(`${m[4]}/${m[5]}`);
  if (!a || !b) return null;
  return { a, op, b };
}

/**
 * Prompts that MENTION an expression but ask about something else
 * ("common denominator to solve 2/3 - 3/4", "first step to add 1/3 + 1/4")
 * must NOT be verified against the expression's result.
 */
const NOT_A_RESULT_PROMPT = /denominator|lcd|least common|common multiple|equivalent|first step|next step|order the|compare/i;

/** Prompts that ask for a computed result. */
const RESULT_PROMPT = /^(calculate|compute|what is|what's|solve|find the (sum|difference|result|value|total)|simplify|work out)/i;

function isCheckable(prompt: string): boolean {
  return RESULT_PROMPT.test(prompt.trim()) && !NOT_A_RESULT_PROMPT.test(prompt);
}

/** Compare the model's answer to the exact expected value. Accepts a/b, integers, and decimals. */
function answerMatches(expected: Fraction, answer: string): boolean {
  const trimmed = answer.trim();
  const frac = parseFrac(trimmed);
  if (frac) {
    const e = reduce(expected);
    const a = reduce(frac);
    return e.n === a.n && e.d === a.d;
  }
  const dec = trimmed.match(/^-?\d+(\.\d+)?$/);
  if (dec) {
    const value = Number(trimmed);
    const e = reduce(expected);
    return Math.abs(value - Number(e.n) / Number(e.d)) < 1e-9;
  }
  return false;
}

export type ArithmeticVerdict = { questionIndex: number; prompt: string; answer: string; expected: string };

/**
 * Returns one entry per question whose checkable arithmetic is WRONG.
 * Empty array = all checkable questions verified correct (or none checkable).
 */
export function findArithmeticErrors(assignment: GeneratedAdaptiveAssignment): ArithmeticVerdict[] {
  const errors: ArithmeticVerdict[] = [];
  assignment.questions.forEach((q, i) => {
    if (q.type === 'true_false') return;
    if (!isCheckable(q.prompt)) return;
    const expr = extractExpression(q.prompt);
    if (!expr) return;
    const n = expr.op === '+' ? expr.a.n * expr.b.d + expr.b.n * expr.a.d : expr.a.n * expr.b.d - expr.b.n * expr.a.d;
    const d = expr.a.d * expr.b.d;
    const expected: Fraction = { n, d };
    if (!answerMatches(expected, String(q.correctAnswer))) {
      errors.push({ questionIndex: i, prompt: q.prompt, answer: String(q.correctAnswer), expected: fracToString(expected) });
    }
  });
  return errors;
}
