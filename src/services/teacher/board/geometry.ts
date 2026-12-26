/**
 * Exact geometry constructions for the board.
 *
 * The model describes a figure by its constraints ("triangle ABC with AB = 5,
 * BC = 6, angle B = 60°", "perpendicular from C to AB, foot D"). We solve it to
 * coordinates here; every length or angle the board labels is MEASURED from the
 * solved figure, so a label can never disagree with the drawing. Contradictory
 * or ambiguous constraints are refused (the teacher then says it instead).
 */
import { formatNumber } from "./mathExpr";

type Pt = { x: number; y: number };

export type GeoStep =
  | { point: string; at?: [number, number] }
  | { segment: string; length?: number; angle?: number; dashed?: boolean }
  | { triangle: string; sides?: Record<string, number>; angles?: Record<string, number> }
  | { circle: string; center: string; radius?: number; through?: string }
  | { midpoint: string; of: string }
  | { perpendicular: string; from: string; to: string }
  | { polygon: string }
  | { regular_polygon: string; side: number }
  | { show_lengths: string[] }
  | { show_angles: string[] };

export interface GeometryRequest {
  steps: GeoStep[];
  unit?: string;
}

export interface GeometryRender {
  view: { x: [number, number]; y: [number, number] };
  points: { name: string; x: number; y: number }[];
  segments: { from: string; to: string; dashed?: boolean; label?: string }[];
  circles: { center: string; r: number; label?: string }[];
  angles: { at: string; from: string; to: string; label: string; right: boolean }[];
}

export class GeometryError extends Error {}

const NAME = /^[A-Z]'?$/;
const DEG = Math.PI / 180;
const EPS = 1e-6;

function splitNames(s: string): string[] {
  const out = s.match(/[A-Z]'?/g) ?? [];
  if (out.join("") !== s) throw new GeometryError(`bad point names: ${s}`);
  return out;
}

function dist(a: Pt, b: Pt): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function angleAt(at: Pt, p: Pt, q: Pt): number {
  const a1 = Math.atan2(p.y - at.y, p.x - at.x);
  const a2 = Math.atan2(q.y - at.y, q.x - at.x);
  let d = Math.abs(a1 - a2) / DEG;
  if (d > 180) d = 360 - d;
  return d;
}

function positive(n: unknown, what: string): number {
  if (typeof n !== "number" || !Number.isFinite(n) || n <= 0 || n > 1e4) {
    throw new GeometryError(`${what} must be a positive number`);
  }
  return n;
}

/** Solve a triangle from any determining set of sides a,b,c and angles A,B,C (degrees). */
export function solveTriangle(input: {
  a?: number;
  b?: number;
  c?: number;
  A?: number;
  B?: number;
  C?: number;
}): { a: number; b: number; c: number; A: number; B: number; C: number } {
  const { a, b, c } = input;
  let { A, B, C } = input;
  const angles = [A, B, C].filter((v) => v !== undefined) as number[];
  for (const v of angles) if (!(v > 0 && v < 180)) throw new GeometryError("angles must be between 0° and 180°");
  if (angles.length === 3 && Math.abs(A! + B! + C! - 180) > 1e-6) throw new GeometryError("angles do not add up to 180°");
  if (angles.reduce((s, v) => s + v, 0) >= 180 && angles.length === 2) throw new GeometryError("two angles already reach 180°");
  // Third angle from two.
  if (angles.length === 2) {
    if (A === undefined) A = 180 - B! - C!;
    else if (B === undefined) B = 180 - A - C!;
    else C = 180 - A - B!;
  }
  const sides = [a, b, c].filter((v) => v !== undefined).length;
  const nAngles = [A, B, C].filter((v) => v !== undefined).length;
  if (sides === 0) throw new GeometryError("need at least one side length");

  const sin = (d: number) => Math.sin(d * DEG);
  const cos = (d: number) => Math.cos(d * DEG);
  const acos = (v: number) => {
    if (v < -1 - 1e-9 || v > 1 + 1e-9) throw new GeometryError("these lengths cannot make a triangle");
    return Math.acos(Math.max(-1, Math.min(1, v))) / DEG;
  };

  if (nAngles === 3) {
    // ASA/AAS: law of sines from any known side.
    const k = a !== undefined ? a / sin(A!) : b !== undefined ? b / sin(B!) : c! / sin(C!);
    const want = { a: k * sin(A!), b: k * sin(B!), c: k * sin(C!) };
    for (const key of ["a", "b", "c"] as const) {
      const given = input[key];
      if (given !== undefined && Math.abs(given - want[key]) > 1e-6 * Math.max(1, given)) {
        throw new GeometryError("the sides and angles given contradict each other");
      }
    }
    return { ...want, A: A!, B: B!, C: C! };
  }

  if (sides === 3) {
    if (a! + b! <= c! + EPS || a! + c! <= b! + EPS || b! + c! <= a! + EPS) {
      throw new GeometryError("these lengths cannot make a triangle (triangle inequality)");
    }
    const sA = acos((b! * b! + c! * c! - a! * a!) / (2 * b! * c!));
    const sB = acos((a! * a! + c! * c! - b! * b!) / (2 * a! * c!));
    const sC = 180 - sA - sB;
    for (const [given, got] of [
      [A, sA],
      [B, sB],
      [C, sC],
    ] as const) {
      if (given !== undefined && Math.abs(given - got) > 1e-4) throw new GeometryError("the sides and angles given contradict each other");
    }
    return { a: a!, b: b!, c: c!, A: sA, B: sB, C: sC };
  }

  if (sides === 2 && nAngles >= 1) {
    // SAS: the angle between the two known sides.
    if (a !== undefined && b !== undefined && C !== undefined) {
      const cc = Math.sqrt(a * a + b * b - 2 * a * b * cos(C));
      return solveTriangle({ a, b, c: cc });
    }
    if (b !== undefined && c !== undefined && A !== undefined) {
      const aa = Math.sqrt(b * b + c * c - 2 * b * c * cos(A));
      return solveTriangle({ a: aa, b, c });
    }
    if (a !== undefined && c !== undefined && B !== undefined) {
      const bb = Math.sqrt(a * a + c * c - 2 * a * c * cos(B));
      return solveTriangle({ a, b: bb, c });
    }
    // SSA: unique only when the known angle is opposite the longer known side (or is ≥ 90°).
    const pairs: [number | undefined, number | undefined, "a" | "b" | "c"][] = [
      [a, A, "a"],
      [b, B, "b"],
      [c, C, "c"],
    ];
    const known = pairs.find(([s, ang]) => s !== undefined && ang !== undefined);
    const other = pairs.find(([s, ang]) => s !== undefined && ang === undefined);
    if (known && other) {
      const [s1, ang1] = known as [number, number, string];
      const [s2, , name2] = other as [number, undefined, "a" | "b" | "c"];
      if (s1 < s2 - EPS && ang1 < 90) throw new GeometryError("ambiguous triangle (two shapes fit) — give another measurement");
      const sin2 = (s2 * sin(ang1)) / s1;
      if (sin2 > 1 + 1e-9) throw new GeometryError("no triangle has these measurements");
      const ang2 = Math.asin(Math.min(1, sin2)) / DEG;
      const next: Record<string, number> = { [known[2]]: s1, [name2]: s2 };
      const angName = (x: string) => x.toUpperCase();
      next[angName(known[2])] = ang1;
      next[angName(name2)] = ang2;
      return solveTriangle(next as never);
    }
  }
  throw new GeometryError("not enough information to draw this triangle");
}

export function buildGeometry(req: GeometryRequest): GeometryRender {
  if (!Array.isArray(req.steps) || req.steps.length === 0 || req.steps.length > 30) {
    throw new GeometryError("need 1–30 construction steps");
  }
  const unit = req.unit && /^[a-z]{1,3}$/.test(req.unit) ? ` ${req.unit}` : "";
  const pts = new Map<string, Pt>();
  const order: string[] = [];
  const segs: { from: string; to: string; dashed?: boolean; showLen?: boolean }[] = [];
  const circles: { center: string; r: number }[] = [];
  const angleMarks: { at: string; from: string; to: string; right: boolean }[] = [];
  const lengthLabels = new Set<string>();

  const setPt = (name: string, p: Pt) => {
    if (!NAME.test(name)) throw new GeometryError(`bad point name ${name}`);
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) throw new GeometryError(`could not place ${name}`);
    if (!pts.has(name)) order.push(name);
    pts.set(name, p);
  };
  const need = (name: string): Pt => {
    const p = pts.get(name);
    if (!p) throw new GeometryError(`point ${name} is used before it is made`);
    return p;
  };
  const addSeg = (from: string, to: string, dashed?: boolean) => {
    if (!segs.some((s) => (s.from === from && s.to === to) || (s.from === to && s.to === from))) {
      segs.push({ from, to, dashed });
    }
  };

  for (const step of req.steps) {
    if ("point" in step) {
      const at = step.at ?? [pts.size === 0 ? 0 : pts.size * 2, 0];
      setPt(step.point, { x: Number(at[0]), y: Number(at[1]) });
    } else if ("segment" in step) {
      const [p, q] = splitNames(step.segment);
      if (!q) throw new GeometryError(`segment needs two points: ${step.segment}`);
      if (!pts.has(p)) setPt(p, { x: 0, y: 0 });
      if (!pts.has(q)) {
        const len = positive(step.length, `length of ${step.segment}`);
        const dir = (typeof step.angle === "number" ? step.angle : 0) * DEG;
        const P = need(p);
        setPt(q, { x: P.x + len * Math.cos(dir), y: P.y + len * Math.sin(dir) });
      } else if (step.length !== undefined && Math.abs(dist(need(p), need(q)) - step.length) > 1e-6 * step.length) {
        throw new GeometryError(`${step.segment} cannot be ${step.length}: it is already ${formatNumber(dist(need(p), need(q)), 2)}`);
      }
      addSeg(p, q, step.dashed);
    } else if ("triangle" in step) {
      const [A, B, C] = splitNames(step.triangle);
      if (!C) throw new GeometryError("triangle needs three points");
      const sides = step.sides ?? {};
      const side = (u: string, v: string) => sides[u + v] ?? sides[v + u];
      const ang = step.angles ?? {};
      const input = {
        c: side(A, B),
        a: side(B, C),
        b: side(C, A),
        A: ang[A],
        B: ang[B],
        C: ang[C],
      };
      // An existing AB fixes c.
      if (pts.has(A) && pts.has(B)) {
        const existing = dist(need(A), need(B));
        if (input.c !== undefined && Math.abs(input.c - existing) > 1e-6 * existing) {
          throw new GeometryError(`${A}${B} is already ${formatNumber(existing, 2)}`);
        }
        input.c = existing;
      }
      const t = solveTriangle(input);
      if (!pts.has(A)) setPt(A, { x: 0, y: 0 });
      const PA = need(A);
      if (!pts.has(B)) setPt(B, { x: PA.x + t.c, y: PA.y });
      const PB = need(B);
      const base = Math.atan2(PB.y - PA.y, PB.x - PA.x);
      const placedC = { x: PA.x + t.b * Math.cos(base + t.A * DEG), y: PA.y + t.b * Math.sin(base + t.A * DEG) };
      if (pts.has(C) && dist(need(C), placedC) > 1e-6 * Math.max(1, t.b)) {
        throw new GeometryError(`${C} is already placed somewhere else`);
      }
      setPt(C, { x: PA.x + t.b * Math.cos(base + t.A * DEG), y: PA.y + t.b * Math.sin(base + t.A * DEG) });
      addSeg(A, B);
      addSeg(B, C);
      addSeg(C, A);
      for (const [name, val, from, to] of [
        [A, t.A, B, C],
        [B, t.B, A, C],
        [C, t.C, A, B],
      ] as const) {
        if (Math.abs(val - 90) < 1e-6) angleMarks.push({ at: name, from, to, right: true });
      }
    } else if ("circle" in step) {
      const O = need(step.center);
      const r =
        step.through !== undefined ? dist(O, need(step.through)) : positive(step.radius, `radius of ${step.circle}`);
      circles.push({ center: step.center, r });
    } else if ("midpoint" in step) {
      const [p, q] = splitNames(step.of);
      const P = need(p);
      const Q = need(q);
      setPt(step.midpoint, { x: (P.x + Q.x) / 2, y: (P.y + Q.y) / 2 });
    } else if ("perpendicular" in step) {
      const [p, q] = splitNames(step.to);
      const P = need(p);
      const Q = need(q);
      const C = need(step.from);
      const dx = Q.x - P.x;
      const dy = Q.y - P.y;
      const t = ((C.x - P.x) * dx + (C.y - P.y) * dy) / (dx * dx + dy * dy);
      setPt(step.perpendicular, { x: P.x + t * dx, y: P.y + t * dy });
      addSeg(step.from, step.perpendicular, true);
      if (dist(C, need(step.perpendicular)) > EPS) {
        angleMarks.push({ at: step.perpendicular, from: step.from, to: t < 1 ? q : p, right: true });
      }
    } else if ("polygon" in step) {
      const names = splitNames(step.polygon);
      if (names.length < 3) throw new GeometryError("polygon needs at least three points");
      names.forEach((n, i) => addSeg(n, names[(i + 1) % names.length]));
    } else if ("regular_polygon" in step) {
      const names = splitNames(step.regular_polygon);
      if (names.length < 3 || names.length > 12) throw new GeometryError("regular polygon needs 3–12 points");
      const s = positive(step.side, "side");
      const start = pts.get(names[0]) ?? { x: 0, y: 0 };
      if (!pts.has(names[0])) setPt(names[0], start);
      const ext = (2 * Math.PI) / names.length;
      let cur = start;
      for (let i = 1; i < names.length; i++) {
        cur = { x: cur.x + s * Math.cos(ext * (i - 1)), y: cur.y + s * Math.sin(ext * (i - 1)) };
        setPt(names[i], cur);
      }
      names.forEach((n, i) => addSeg(n, names[(i + 1) % names.length]));
    } else if ("show_lengths" in step) {
      for (const s of step.show_lengths.slice(0, 12)) {
        const [p, q] = splitNames(s);
        need(p);
        need(q);
        lengthLabels.add(`${p}${q}`);
        addSeg(p, q);
      }
    } else if ("show_angles" in step) {
      for (const s of step.show_angles.slice(0, 8)) {
        const [p, at, q] = splitNames(s);
        if (!q) throw new GeometryError(`angle needs three points: ${s}`);
        need(p);
        need(at);
        need(q);
        if (!angleMarks.some((m) => m.at === at && ((m.from === p && m.to === q) || (m.from === q && m.to === p)))) {
          angleMarks.push({ at, from: p, to: q, right: false });
        } else {
          // Already a right-angle box; keep it.
        }
      }
    } else {
      throw new GeometryError("unknown construction step");
    }
  }

  // Bounding box (circles included), padded, equal aspect.
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  const grow = (x: number, y: number) => {
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  };
  for (const p of pts.values()) grow(p.x, p.y);
  for (const c of circles) {
    const O = need(c.center);
    grow(O.x - c.r, O.y - c.r);
    grow(O.x + c.r, O.y + c.r);
  }
  const w = Math.max(maxX - minX, 1);
  const h = Math.max(maxY - minY, 1);
  const size = Math.max(w, h) * 1.3;
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;

  const r6 = (v: number) => Math.round(v * 1e6) / 1e6;
  return {
    view: { x: [r6(cx - size / 2), r6(cx + size / 2)], y: [r6(cy - size / 2), r6(cy + size / 2)] },
    points: order.map((name) => ({ name, x: r6(pts.get(name)!.x), y: r6(pts.get(name)!.y) })),
    segments: segs.map((s) => ({
      from: s.from,
      to: s.to,
      dashed: s.dashed || undefined,
      label:
        lengthLabels.has(s.from + s.to) || lengthLabels.has(s.to + s.from)
          ? `${formatNumber(dist(need(s.from), need(s.to)), 2)}${unit}`
          : undefined,
    })),
    circles: circles.map((c) => ({ center: c.center, r: r6(c.r) })),
    angles: angleMarks.map((m) => ({
      ...m,
      label: m.right ? "" : `${formatNumber(angleAt(need(m.at), need(m.from), need(m.to)), 1)}°`,
    })),
  };
}
