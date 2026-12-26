/**
 * Chemistry for the board, checked before anything is drawn.
 *
 * - Equations: every atom and the total charge must balance. A wrong one is refused,
 *   with the balanced form in the reason so the teacher can say it and send it again.
 *   A skeleton equation the student is about to balance is allowed when marked as one.
 * - Molecules (SMILES): parsed and valence-checked here; the formula and molar mass on
 *   the board are computed, never written by the model.
 */

export class ChemError extends Error {}

/* --------------------------------- elements -------------------------------- */

/** Standard atomic weights (IUPAC, abridged), elements 1–86 plus a few heavy ones schools meet. */
const MASS: Record<string, number> = {
  H: 1.008, He: 4.0026, Li: 6.94, Be: 9.0122, B: 10.81, C: 12.011, N: 14.007, O: 15.999, F: 18.998, Ne: 20.18,
  Na: 22.99, Mg: 24.305, Al: 26.982, Si: 28.085, P: 30.974, S: 32.06, Cl: 35.45, Ar: 39.948, K: 39.098, Ca: 40.078,
  Sc: 44.956, Ti: 47.867, V: 50.942, Cr: 51.996, Mn: 54.938, Fe: 55.845, Co: 58.933, Ni: 58.693, Cu: 63.546, Zn: 65.38,
  Ga: 69.723, Ge: 72.63, As: 74.922, Se: 78.971, Br: 79.904, Kr: 83.798, Rb: 85.468, Sr: 87.62, Y: 88.906, Zr: 91.224,
  Nb: 92.906, Mo: 95.95, Tc: 98, Ru: 101.07, Rh: 102.91, Pd: 106.42, Ag: 107.87, Cd: 112.41, In: 114.82, Sn: 118.71,
  Sb: 121.76, Te: 127.6, I: 126.9, Xe: 131.29, Cs: 132.91, Ba: 137.33, La: 138.91, Ce: 140.12, Pr: 140.91, Nd: 144.24,
  Pm: 145, Sm: 150.36, Eu: 151.96, Gd: 157.25, Tb: 158.93, Dy: 162.5, Ho: 164.93, Er: 167.26, Tm: 168.93, Yb: 173.05,
  Lu: 174.97, Hf: 178.49, Ta: 180.95, W: 183.84, Re: 186.21, Os: 190.23, Ir: 192.22, Pt: 195.08, Au: 196.97, Hg: 200.59,
  Tl: 204.38, Pb: 207.2, Bi: 208.98, Po: 209, At: 210, Rn: 222, Fr: 223, Ra: 226, Ac: 227, Th: 232.04, Pa: 231.04, U: 238.03,
  Np: 237, Pu: 244, Am: 243,
};

export const isElement = (s: string) => s in MASS;

/* --------------------------------- formulas -------------------------------- */

export interface Formula {
  /** As written, without state symbol, e.g. "CuSO4.5H2O", "SO4^2-", "e-". */
  text: string;
  atoms: Record<string, number>;
  charge: number;
  state: "s" | "l" | "g" | "aq" | null;
}

const STATE_RE = /\((s|l|g|aq)\)$/;

/**
 * "H2O", "Ca(OH)2", "CuSO4.5H2O" / "CuSO4·5H2O", "[Fe(CN)6]^3-", "SO4^{2-}", "Na+", "Fe3+", "e-", "NH4+(aq)".
 */
export function parseFormula(raw: string): Formula {
  let s = raw.trim().replace(/\s+/g, "");
  if (!s) throw new ChemError("empty formula");
  let state: Formula["state"] = null;
  const st = s.match(STATE_RE);
  if (st) {
    state = st[1] as Formula["state"];
    s = s.slice(0, -st[0].length);
  }
  // Charge at the end: ^2-, ^{2-}, ^+, 2+ / 3- (after an element/bracket), + / -
  let charge = 0;
  const ch = s.match(/\^\{?(\d*)([+-])\}?$/) ?? s.match(/(?<=[A-Za-z)\]])(\d*)([+-])$/);
  let body = s;
  if (ch) {
    charge = (ch[2] === "+" ? 1 : -1) * (ch[1] ? Number(ch[1]) : 1);
    body = s.slice(0, s.length - ch[0].length);
  }
  if (body === "e" && charge === -1) return { text: "e-", atoms: {}, charge: -1, state };

  const atoms: Record<string, number> = {};
  for (const part of body.split(/[.·*]/)) {
    const m = part.match(/^(\d+)(.*)$/);
    const mult = m ? Number(m[1]) : 1;
    const group = parseGroup(m ? m[2] : part);
    for (const [el, n] of Object.entries(group)) atoms[el] = (atoms[el] ?? 0) + n * mult;
  }
  if (!Object.keys(atoms).length) throw new ChemError(`"${raw}" is not a formula`);
  // Keep "^" charges in mhchem form for display: SO4^2-
  const text = ch ? `${body}^${ch[1]}${ch[2]}` : body;
  return { text, atoms, charge, state };
}

function parseGroup(s: string): Record<string, number> {
  const stack: Record<string, number>[] = [{}];
  let i = 0;
  const add = (el: string, n: number) => {
    const top = stack[stack.length - 1];
    top[el] = (top[el] ?? 0) + n;
  };
  const readNum = () => {
    const m = s.slice(i).match(/^\d+/);
    if (!m) return 1;
    i += m[0].length;
    return Number(m[0]);
  };
  while (i < s.length) {
    const c = s[i];
    if (c === "(" || c === "[") {
      stack.push({});
      i++;
    } else if (c === ")" || c === "]") {
      if (stack.length < 2) throw new ChemError(`unbalanced brackets in "${s}"`);
      i++;
      const n = readNum();
      const inner = stack.pop()!;
      for (const [el, k] of Object.entries(inner)) add(el, k * n);
    } else {
      const m = s.slice(i).match(/^[A-Z][a-z]?/);
      if (!m) throw new ChemError(`"${s}" is not a formula`);
      if (!isElement(m[0])) throw new ChemError(`${m[0]} is not an element`);
      i += m[0].length;
      add(m[0], readNum());
    }
  }
  if (stack.length !== 1) throw new ChemError(`unbalanced brackets in "${s}"`);
  return stack[0];
}

/* --------------------------------- equations ------------------------------- */

export interface Term {
  coef: number;
  formula: Formula;
}

export interface Equation {
  left: Term[];
  right: Term[];
  arrow: "->" | "<=>";
}

const ARROW_RE = /\s*(<=>|⇌|<->|->|→|=)\s*/;

export function parseEquation(raw: string): Equation {
  const parts = raw.split(ARROW_RE);
  if (parts.length !== 3) throw new ChemError("an equation needs one arrow: reactants -> products");
  const arrow = /<=>|⇌|<->/.test(parts[1]) ? "<=>" : "->";
  const side = (s: string): Term[] => {
    // Terms are separated by " + " (with spaces), so the + of a charge (Na+) is kept.
    const terms = s.trim().split(/\s+\+\s+/);
    return terms.map((t) => {
      const m = t.trim().match(/^(\d+(?:\/\d+)?)\s*(.+)$/);
      const coef = m ? (m[1].includes("/") ? Number(m[1].split("/")[0]) / Number(m[1].split("/")[1]) : Number(m[1])) : 1;
      if (!(coef > 0)) throw new ChemError(`bad coefficient in "${t}"`);
      return { coef, formula: parseFormula(m ? m[2] : t) };
    });
  };
  const left = side(parts[0]);
  const right = side(parts[2]);
  if (!left.length || !right.length) throw new ChemError("an equation needs something on both sides");
  return { left, right, arrow };
}

const near = (a: number, b: number) => Math.abs(a - b) < 1e-9;

export interface BalanceCheck {
  balanced: boolean;
  /** Atom (or "charge") counts that differ: { O: [2, 1] } = 2 on the left, 1 on the right. */
  differences: Record<string, [number, number]>;
}

export function checkBalance(eq: Equation): BalanceCheck {
  const count = (terms: Term[]) => {
    const c: Record<string, number> = { charge: 0 };
    for (const t of terms) {
      for (const [el, n] of Object.entries(t.formula.atoms)) c[el] = (c[el] ?? 0) + n * t.coef;
      c.charge += t.formula.charge * t.coef;
    }
    return c;
  };
  const l = count(eq.left);
  const r = count(eq.right);
  const differences: BalanceCheck["differences"] = {};
  for (const k of new Set([...Object.keys(l), ...Object.keys(r)])) {
    if (!near(l[k] ?? 0, r[k] ?? 0)) differences[k] = [l[k] ?? 0, r[k] ?? 0];
  }
  return { balanced: Object.keys(differences).length === 0, differences };
}

/* Exact rational arithmetic for balancing (coefficients are small, numbers stay safe). */
type Q = [number, number];
const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : Math.abs(a));
const q = (n: number, d = 1): Q => {
  if (d < 0) [n, d] = [-n, -d];
  const g = gcd(n, d) || 1;
  return [n / g, d / g];
};
const qsub = (a: Q, b: Q): Q => q(a[0] * b[1] - b[0] * a[1], a[1] * b[1]);
const qmul = (a: Q, b: Q): Q => q(a[0] * b[0], a[1] * b[1]);
const qdiv = (a: Q, b: Q): Q => q(a[0] * b[1], a[1] * b[0]);

/**
 * Smallest whole-number coefficients that balance the species of `eq` (the given
 * coefficients are ignored). Null when there is no single answer (no solution, or
 * more than one independent way to balance it).
 */
export function balance(eq: Equation): number[] | null {
  const species = [...eq.left, ...eq.right];
  const nL = eq.left.length;
  const keys = [...new Set(species.flatMap((t) => Object.keys(t.formula.atoms)))];
  const rows: Q[][] = keys.map((k) => species.map((t, j) => q((t.formula.atoms[k] ?? 0) * (j < nL ? 1 : -1))));
  rows.push(species.map((t, j) => q(t.formula.charge * (j < nL ? 1 : -1))));
  const n = species.length;
  // Row-reduce.
  const pivots: number[] = [];
  let r = 0;
  for (let c = 0; c < n && r < rows.length; c++) {
    const p = rows.findIndex((row, i) => i >= r && row[c][0] !== 0);
    if (p < 0) continue;
    [rows[r], rows[p]] = [rows[p], rows[r]];
    const pv = rows[r][c];
    rows[r] = rows[r].map((v) => qdiv(v, pv));
    for (let i = 0; i < rows.length; i++) {
      if (i !== r && rows[i][c][0] !== 0) {
        const f = rows[i][c];
        rows[i] = rows[i].map((v, j) => qsub(v, qmul(f, rows[r][j])));
      }
    }
    pivots.push(c);
    r++;
  }
  const free = [...Array(n).keys()].filter((c) => !pivots.includes(c));
  if (free.length !== 1) return null;
  const fc = free[0];
  const sol: Q[] = Array(n).fill(q(0));
  sol[fc] = q(1);
  pivots.forEach((c, i) => (sol[c] = q(-rows[i][fc][0], rows[i][fc][1])));
  const lcm = sol.reduce((m, v) => (m * v[1]) / gcd(m, v[1]), 1);
  let ints = sol.map((v) => (v[0] * lcm) / v[1]);
  if (ints.every((v) => v <= 0)) ints = ints.map((v) => -v);
  if (ints.some((v) => v <= 0)) return null;
  const g = ints.reduce((a, b) => gcd(a, b));
  return ints.map((v) => v / g);
}

const termText = (t: Term, withState = true) =>
  `${t.coef === 1 ? "" : `${t.coef} `}${t.formula.text}${withState && t.formula.state ? `(${t.formula.state})` : ""}`;

export function equationText(eq: Equation, withState = true): string {
  return `${eq.left.map((t) => termText(t, withState)).join(" + ")} ${eq.arrow} ${eq.right.map((t) => termText(t, withState)).join(" + ")}`;
}

/** mhchem source for KaTeX: \ce{2 H2 + O2 -> 2 H2O}. */
export function equationTex(eq: Equation): string {
  return `\\ce{${equationText(eq).replace(/·|\*/g, ".")}}`;
}

export interface ChemEquationRender {
  tex: string;
  balanced: boolean;
  /** Plain-words check result for the caption, e.g. "Balanced: 4 H, 2 O on each side". */
  check: string;
}

export function buildChemEquation(input: { equation: string; skeleton?: boolean }): ChemEquationRender {
  const eq = parseEquation(input.equation);
  const res = checkBalance(eq);
  if (res.balanced) {
    const l: Record<string, number> = {};
    for (const t of eq.left) for (const [el, n] of Object.entries(t.formula.atoms)) l[el] = (l[el] ?? 0) + n * t.coef;
    const counts = Object.entries(l).map(([el, n]) => `${Number(n.toFixed(3))} ${el}`).join(", ");
    return { tex: equationTex(eq), balanced: true, check: `Balanced: ${counts} on each side` };
  }
  const coefs = balance(eq);
  const fixed = coefs
    ? equationText({ ...eq, left: eq.left.map((t, i) => ({ ...t, coef: coefs[i] })), right: eq.right.map((t, i) => ({ ...t, coef: coefs[eq.left.length + i] })) }, false)
    : null;
  if (input.skeleton) {
    // Shown to be balanced by the student: written without any coefficients.
    const bare = { ...eq, left: eq.left.map((t) => ({ ...t, coef: 1 })), right: eq.right.map((t) => ({ ...t, coef: 1 })) };
    if (!coefs) throw new ChemError("this equation cannot be balanced; check the formulas");
    return { tex: equationTex(bare), balanced: false, check: "Not balanced yet" };
  }
  const what = Object.entries(res.differences)
    .map(([k, [a, b]]) => `${k === "charge" ? "charge" : k} ${Number(a.toFixed(3))} vs ${Number(b.toFixed(3))}`)
    .join(", ");
  throw new ChemError(
    `not balanced (${what}).` + (fixed ? ` Balanced it is: ${fixed}` : " It cannot be balanced as written; check the formulas.") +
      ' To show it unbalanced for the student to balance, send it with "skeleton": true.',
  );
}

/* ---------------------------------- SMILES --------------------------------- */

const ORGANIC: Record<string, number[]> = { B: [3], C: [4], N: [3, 5], O: [2], P: [3, 5], S: [2, 4, 6], F: [1], Cl: [1], Br: [1], I: [1] };
const AROMATIC_ADDS: Record<string, number> = { b: 1, c: 1, n: 1, p: 1, o: 0, s: 0 };

interface SAtom {
  el: string;
  aromatic: boolean;
  bracket: boolean;
  hCount: number; // explicit (bracket) H
  charge: number;
  bondSum: number;
}

export interface MoleculeRender {
  smiles: string;
  formula: string;
  /** Formula with sub/superscripts as mhchem, for the caption. */
  formulaTex: string;
  molarMass: number;
}

/** Parse SMILES (organic subset, bracket atoms, branches, rings, charges); refuse impossible valences. */
export function parseSmiles(smiles: string): { atoms: Record<string, number>; charge: number } {
  const s = smiles.trim();
  if (!s || s.length > 200 || /\s/.test(s)) throw new ChemError("not a valid SMILES string");
  const atoms: SAtom[] = [];
  const branch: number[] = [];
  const rings = new Map<number, { atom: number; order: number }>();
  let prev = -1;
  let bond: number | null = null;
  let i = 0;
  const connect = (a: number, b: number, order: number) => {
    atoms[a].bondSum += order;
    atoms[b].bondSum += order;
  };
  const bondOrder = (a: number, b: number) => bond ?? (atoms[a].aromatic && atoms[b].aromatic ? 1 : 1);
  const addAtom = (at: SAtom) => {
    atoms.push(at);
    const idx = atoms.length - 1;
    if (prev >= 0) connect(prev, idx, bondOrder(prev, idx));
    prev = idx;
    bond = null;
  };
  while (i < s.length) {
    const c = s[i];
    if (c === "(") {
      if (prev < 0) throw new ChemError("a branch must follow an atom");
      branch.push(prev);
      i++;
    } else if (c === ")") {
      if (!branch.length) throw new ChemError("unbalanced brackets");
      prev = branch.pop()!;
      i++;
    } else if ("-=#$:/\\".includes(c)) {
      bond = c === "=" ? 2 : c === "#" ? 3 : c === "$" ? 4 : 1;
      i++;
    } else if (c === ".") {
      prev = -1;
      bond = null;
      i++;
    } else if (/\d|%/.test(c)) {
      let n: number;
      if (c === "%") {
        n = Number(s.slice(i + 1, i + 3));
        if (!Number.isFinite(n)) throw new ChemError("bad ring number");
        i += 3;
      } else {
        n = Number(c);
        i++;
      }
      if (prev < 0) throw new ChemError("a ring number must follow an atom");
      const open = rings.get(n);
      if (open) {
        connect(open.atom, prev, bond ?? open.order);
        rings.delete(n);
      } else rings.set(n, { atom: prev, order: bond ?? 1 });
      bond = null;
    } else if (c === "[") {
      const end = s.indexOf("]", i);
      if (end < 0) throw new ChemError("unclosed [");
      const inner = s.slice(i + 1, end);
      const m = inner.match(/^(\d+)?([A-Z][a-z]?|[bcnops]|se|as)(@{0,2})(H\d?)?([+-]\d*|[+]+|[-]+)?(:\d+)?$/);
      if (!m) throw new ChemError(`[${inner}] is not a valid atom`);
      const aromatic = /^[a-z]/.test(m[2]);
      const el = aromatic ? m[2][0].toUpperCase() + m[2].slice(1) : m[2];
      if (!isElement(el)) throw new ChemError(`${el} is not an element`);
      const hCount = m[4] ? (m[4].length > 1 ? Number(m[4].slice(1)) : 1) : 0;
      let charge = 0;
      if (m[5]) {
        const sign = m[5][0] === "+" ? 1 : -1;
        const rest = m[5].slice(1);
        charge = sign * (rest === "" ? 1 : /^\d+$/.test(rest) ? Number(rest) : m[5].length);
      }
      addAtom({ el, aromatic, bracket: true, hCount, charge, bondSum: aromatic ? 1 : 0 });
      i = end + 1;
    } else {
      const two = s.slice(i, i + 2);
      const sym = two === "Cl" || two === "Br" ? two : c;
      const aromatic = /^[bcnops]$/.test(sym);
      const el = aromatic ? sym.toUpperCase() : sym;
      if (!(el in ORGANIC)) throw new ChemError(`"${sym}" must be written in brackets, like [${sym}]`);
      addAtom({ el, aromatic, bracket: false, hCount: 0, charge: 0, bondSum: aromatic ? AROMATIC_ADDS[sym] : 0 });
      i += sym.length;
    }
  }
  if (branch.length) throw new ChemError("unbalanced brackets");
  if (rings.size) throw new ChemError("a ring is not closed");
  if (!atoms.length) throw new ChemError("no atoms");

  const counts: Record<string, number> = {};
  let charge = 0;
  for (const a of atoms) {
    let h = a.hCount;
    if (!a.bracket) {
      const v = ORGANIC[a.el].find((x) => x >= a.bondSum);
      if (v === undefined) throw new ChemError(`${a.el} cannot make ${a.bondSum} bonds`);
      h = v - a.bondSum;
    } else if (ORGANIC[a.el]) {
      const max = Math.max(...ORGANIC[a.el]) + Math.abs(a.charge);
      if (a.bondSum + a.hCount > max) throw new ChemError(`${a.el} cannot make ${a.bondSum + a.hCount} bonds`);
    }
    counts[a.el] = (counts[a.el] ?? 0) + 1;
    if (h) counts.H = (counts.H ?? 0) + h;
    charge += a.charge;
  }
  return { atoms: counts, charge };
}

/** Hill order: C, then H, then the rest alphabetically (alphabetical throughout without carbon). */
export function hillFormula(atoms: Record<string, number>, charge = 0): string {
  const els = Object.keys(atoms);
  const order = atoms.C
    ? ["C", ...(atoms.H ? ["H"] : []), ...els.filter((e) => e !== "C" && e !== "H").sort()]
    : els.sort();
  const f = order.map((e) => `${e}${atoms[e] > 1 ? atoms[e] : ""}`).join("");
  if (!charge) return f;
  return `${f}^${Math.abs(charge) > 1 ? Math.abs(charge) : ""}${charge > 0 ? "+" : "-"}`;
}

export function molarMass(atoms: Record<string, number>): number {
  return Math.round(Object.entries(atoms).reduce((m, [el, n]) => m + MASS[el] * n, 0) * 100) / 100;
}

export function buildMolecule(input: { smiles: string }): MoleculeRender {
  const { atoms, charge } = parseSmiles(input.smiles);
  const formula = hillFormula(atoms, charge);
  return { smiles: input.smiles.trim(), formula, formulaTex: `\\ce{${formula}}`, molarMass: molarMass(atoms) };
}
