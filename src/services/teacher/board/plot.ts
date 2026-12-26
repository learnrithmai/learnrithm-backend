/**
 * Function plots for the board. The server samples every curve and computes
 * every marked point itself — the model only names functions and asks for
 * features ("roots", "y_intercept", "turning_points"), it never supplies a
 * coordinate that ends up on screen unchecked.
 */
import { formatNumber, parseExpression, toTex } from "./mathExpr";
import { realRoots } from "./mathCheck";

export interface PlotRequest {
  functions: { expr: string; label?: string }[];
  x?: [number, number];
  y?: [number, number];
  features?: ("roots" | "y_intercept" | "turning_points")[];
  /** Points to mark by x only; y is computed from the named function. */
  points?: { x: number; on?: number; label?: string }[];
}

export interface PlotPoint {
  x: number;
  y: number;
  label: string;
}

export interface PlotRender {
  view: { x: [number, number]; y: [number, number] };
  curves: { tex: string; label?: string; segments: [number, number][][] }[];
  points: PlotPoint[];
}

export class PlotError extends Error {}

const SAMPLES = 480;
const MAX_FUNCS = 3;
/** Words only in model labels — numbers on the board come from our maths. */
const SAFE_LABEL = /^[A-Za-z][A-Za-z '()-]{0,23}$/;

function cleanLabel(label: string | undefined): string | undefined {
  if (!label) return undefined;
  const t = label.trim();
  return SAFE_LABEL.test(t) ? t : undefined;
}

function coords(x: number, y: number): string {
  return `(${formatNumber(x, 2)}, ${formatNumber(y, 2)})`;
}

export function buildPlot(req: PlotRequest): PlotRender {
  if (!Array.isArray(req.functions) || req.functions.length === 0 || req.functions.length > MAX_FUNCS) {
    throw new PlotError(`need 1–${MAX_FUNCS} functions`);
  }
  const [x0, x1] = req.x ?? [-10, 10];
  if (!(Number.isFinite(x0) && Number.isFinite(x1) && x1 > x0 && x1 - x0 <= 1e4)) {
    throw new PlotError("bad x range");
  }

  const fns = req.functions.map((f) => {
    const parsed = parseExpression(f.expr);
    const extra = parsed.variables.filter((v) => v !== "x");
    if (extra.length) throw new PlotError(`unknown letters in ${f.expr}: ${extra.join(", ")}`);
    return { ...parsed, label: cleanLabel(f.label), f: (x: number) => parsed.fn({ x }) };
  });

  const allYs: number[] = [];
  const sampled = fns.map((fn) => {
    const pts: [number, number][] = [];
    for (let i = 0; i <= SAMPLES; i++) {
      const x = x0 + ((x1 - x0) * i) / SAMPLES;
      const y = fn.f(x);
      pts.push([x, y]);
      if (Number.isFinite(y)) allYs.push(y);
    }
    return pts;
  });
  if (allYs.length < SAMPLES * 0.2) throw new PlotError("function is undefined on most of the range");

  // y view: requested, else a robust range around the data (ignoring spikes near poles).
  let y0: number;
  let y1: number;
  if (req.y && Number.isFinite(req.y[0]) && Number.isFinite(req.y[1]) && req.y[1] > req.y[0]) {
    [y0, y1] = req.y;
  } else {
    const sorted = [...allYs].sort((a, b) => a - b);
    const lo = sorted[Math.floor(sorted.length * 0.03)];
    const hi = sorted[Math.ceil(sorted.length * 0.97) - 1];
    const pad = Math.max((hi - lo) * 0.12, 1);
    y0 = Math.min(lo - pad, 0 - pad / 2);
    y1 = Math.max(hi + pad, 0 + pad / 2);
  }
  const span = y1 - y0;

  const curves = fns.map((fn, k) => {
    const segments: [number, number][][] = [];
    let cur: [number, number][] = [];
    const pts = sampled[k];
    for (let i = 0; i < pts.length; i++) {
      const [x, y] = pts[i];
      const prev = cur[cur.length - 1];
      const broken =
        !Number.isFinite(y) ||
        (prev && Math.abs(y - prev[1]) > span * 0.6 && Math.sign(y - y0) !== Math.sign(prev[1] - y0)) ||
        (prev && Math.abs(y - prev[1]) > span * 2);
      if (broken) {
        if (cur.length > 1) segments.push(cur);
        cur = [];
        if (!Number.isFinite(y)) continue;
      }
      // Clamp far-off-screen values so the SVG stays small; the view clips them.
      cur.push([round4(x), round4(Math.max(y0 - span, Math.min(y1 + span, y)))]);
    }
    if (cur.length > 1) segments.push(cur);
    return { tex: `y = ${toTex(fn.node)}`, label: fn.label, segments };
  });

  const points: PlotPoint[] = [];
  const inView = (x: number, y: number) => x >= x0 && x <= x1 && y >= y0 && y <= y1;
  const features = new Set(req.features ?? []);

  for (const fn of fns) {
    if (features.has("roots")) {
      const rs = realRoots(fn.f) ?? [];
      for (const r of rs.filter((r) => r >= x0 && r <= x1).slice(0, 6)) {
        points.push({ x: round(r), y: 0, label: coords(r, 0) });
      }
    }
    if (features.has("y_intercept") && x0 <= 0 && x1 >= 0) {
      const y = fn.f(0);
      if (Number.isFinite(y)) points.push({ x: 0, y: round(y), label: coords(0, y) });
    }
    if (features.has("turning_points")) {
      const h = 1e-5;
      const d = (x: number) => (fn.f(x + h) - fn.f(x - h)) / (2 * h);
      const rs = realRoots((x) => (x >= x0 && x <= x1 ? d(x) : NaN)) ?? [];
      for (const r of rs.slice(0, 4)) {
        const y = fn.f(r);
        if (Number.isFinite(y) && inView(r, y)) points.push({ x: round(r), y: round(y), label: coords(r, y) });
      }
    }
  }
  for (const p of req.points ?? []) {
    const fn = fns[p.on ?? 0];
    if (!fn || !Number.isFinite(p.x)) continue;
    const y = fn.f(p.x);
    if (!Number.isFinite(y) || !inView(p.x, y)) continue;
    const name = cleanLabel(p.label);
    points.push({ x: round(p.x), y: round(y), label: name ? `${name} ${coords(p.x, y)}` : coords(p.x, y) });
  }

  return { view: { x: [x0, x1], y: [round(y0), round(y1)] }, curves, points: dedupe(points).slice(0, 12) };
}

/** Curve vertices only need screen precision; keeps the payload small. */
function round4(v: number): number {
  return Math.round(v * 1e4) / 1e4;
}

function round(v: number): number {
  return Math.round(v * 1e6) / 1e6;
}

function dedupe(points: PlotPoint[]): PlotPoint[] {
  const out: PlotPoint[] = [];
  for (const p of points) {
    if (!out.some((q) => Math.abs(q.x - p.x) < 1e-6 && Math.abs(q.y - p.y) < 1e-6)) out.push(p);
  }
  return out;
}
