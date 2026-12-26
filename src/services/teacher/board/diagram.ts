/**
 * Diagram parts for the board: forces, circuits, lens ray diagrams, cells and flow
 * charts. The model says WHAT to draw; every number shown (resultant force, meter
 * readings, where an image forms) is computed here, and parts that cannot be right
 * (chloroplasts in an animal cell) are refused.
 */

export class DiagramError extends Error {}

const r3 = (x: number) => Math.round(x * 1000) / 1000;
const fmt = (x: number) => {
  const v = Math.abs(x) >= 100 ? Math.round(x * 10) / 10 : Math.round(x * 100) / 100;
  return String(Object.is(v, -0) ? 0 : v);
};

/* ---------------------------------- forces --------------------------------- */

export type ForceName = "weight" | "normal" | "friction" | "tension" | "thrust" | "drag" | "air resistance" | "push" | "pull" | "lift" | "upthrust" | "applied";
export const FORCE_NAMES: ForceName[] = ["weight", "normal", "friction", "tension", "thrust", "drag", "air resistance", "push", "pull", "lift", "upthrust", "applied"];

export interface ForcesInput {
  object?: "box" | "ball";
  surface?: "none" | "floor" | "slope";
  /** Slope angle in degrees (surface "slope"). */
  angle?: number;
  unit?: string;
  forces: { name: ForceName; direction: "up" | "down" | "left" | "right" | "up_slope" | "down_slope" | "perpendicular" | number; size?: number }[];
}

export interface ForcesRender {
  object: "box" | "ball";
  surface: "none" | "floor" | "slope";
  angle: number;
  /** Arrows: direction in degrees (0 = right, 90 = up), relative length 0.35..1. */
  arrows: { label: string; angle: number; length: number }[];
  resultant: string | null;
}

const DIR: Record<string, number> = { right: 0, up: 90, left: 180, down: 270 };

export function buildForces(input: ForcesInput): ForcesRender {
  const surface = input.surface ?? "none";
  const angle = surface === "slope" ? input.angle ?? 30 : 0;
  if (surface === "slope" && !(angle >= 5 && angle <= 60)) throw new DiagramError("a slope angle must be between 5 and 60 degrees");
  if (!input.forces.length || input.forces.length > 6) throw new DiagramError("between 1 and 6 forces");
  const unit = (input.unit ?? "N").slice(0, 3);
  // The slope rises to the right: up the slope is +angle, into-surface normal is 90 + angle.
  const dirOf = (d: ForcesInput["forces"][number]["direction"]) => {
    if (typeof d === "number") return ((d % 360) + 360) % 360;
    if (d === "up_slope") {
      if (surface !== "slope") throw new DiagramError("up_slope needs a slope");
      return angle;
    }
    if (d === "down_slope") {
      if (surface !== "slope") throw new DiagramError("down_slope needs a slope");
      return 180 + angle;
    }
    if (d === "perpendicular") return surface === "slope" ? 90 + angle : 90;
    return DIR[d];
  };
  const sized = input.forces.every((f) => typeof f.size === "number" && f.size >= 0);
  const max = sized ? Math.max(...input.forces.map((f) => f.size!), 1e-9) : 1;
  const arrows = input.forces.map((f) => {
    if (f.size !== undefined && !(f.size >= 0)) throw new DiagramError("a force size can't be negative");
    const name = f.name[0].toUpperCase() + f.name.slice(1);
    return {
      label: f.size !== undefined ? `${name} ${fmt(f.size)} ${unit}` : name,
      angle: r3(dirOf(f.direction)),
      length: sized ? r3(Math.max(0.35, f.size! / max)) : 0.75,
    };
  });
  let resultant: string | null = null;
  if (sized) {
    let x = 0;
    let y = 0;
    input.forces.forEach((f, i) => {
      x += f.size! * Math.cos((arrows[i].angle * Math.PI) / 180);
      y += f.size! * Math.sin((arrows[i].angle * Math.PI) / 180);
    });
    const mag = Math.hypot(x, y);
    if (mag < 1e-6 * Math.max(1, max)) resultant = `Balanced: resultant force 0 ${unit}`;
    else {
      const deg = ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
      const named: [number, string][] = [[0, "to the right"], [90, "upwards"], [180, "to the left"], [270, "downwards"], [360, "to the right"]];
      const exact = named.find(([a]) => Math.abs(a - deg) < 0.01);
      const along = surface === "slope" && Math.abs(deg - (180 + angle)) < 0.01 ? "down the slope" : surface === "slope" && Math.abs(deg - angle) < 0.01 ? "up the slope" : null;
      resultant = `Resultant force ${fmt(mag)} ${unit} ${along ?? exact?.[1] ?? `at ${fmt(deg)}° from the right`}`;
    }
  }
  return { object: input.object ?? "box", surface, angle, arrows, resultant };
}

/* --------------------------------- circuits -------------------------------- */

export type PartType = "cell" | "battery" | "resistor" | "lamp" | "switch" | "ammeter" | "voltmeter" | "diode" | "led" | "motor" | "fuse" | "variable_resistor" | "ldr" | "thermistor";
export const PART_TYPES: PartType[] = ["cell", "battery", "resistor", "lamp", "switch", "ammeter", "voltmeter", "diode", "led", "motor", "fuse", "variable_resistor", "ldr", "thermistor"];

export interface CircuitPart {
  type: PartType;
  /** Volts for a cell/battery, ohms for a resistor or lamp. */
  value?: number;
  label?: string;
  /** Switches: open or closed (default closed). */
  closed?: boolean;
  /** Voltmeters: the label of the part they are connected across. */
  across?: string;
}

export interface CircuitInput {
  /** Parts round the loop in order; a "parallel" entry holds 2–3 branches. */
  parts: (CircuitPart | { parallel: CircuitPart[][] })[];
}

export interface CircuitRender {
  loop: (RenderPart | { parallel: RenderPart[][] })[];
  /** Computed results, as captions: "Total resistance 6 Ω", "Current 2 A". */
  results: string[];
}

export interface RenderPart {
  type: PartType;
  label: string;
  closed?: boolean;
  /** A meter's computed reading, e.g. "2 A". */
  reading?: string;
  across?: string;
}

const SOURCE: PartType[] = ["cell", "battery"];
const RESISTIVE: PartType[] = ["resistor", "lamp", "variable_resistor", "ldr", "thermistor", "motor"];
const PART_LABEL: Record<PartType, string> = {
  cell: "cell", battery: "battery", resistor: "R", lamp: "lamp", switch: "switch", ammeter: "A", voltmeter: "V", diode: "diode",
  led: "LED", motor: "M", fuse: "fuse", variable_resistor: "R", ldr: "LDR", thermistor: "thermistor",
};

export function buildCircuit(input: CircuitInput): CircuitRender {
  const flat: CircuitPart[] = [];
  for (const p of input.parts) {
    if ("parallel" in p) {
      if (p.parallel.length < 2 || p.parallel.length > 3) throw new DiagramError("a parallel section has 2 or 3 branches");
      for (const b of p.parallel) {
        if (!b.length || b.length > 3) throw new DiagramError("each parallel branch has 1 to 3 parts");
        if (b.some((x) => SOURCE.includes(x.type))) throw new DiagramError("keep cells and batteries in the main loop");
        flat.push(...b);
      }
    } else flat.push(p);
  }
  if (flat.length < 2 || flat.length > 12) throw new DiagramError("a circuit has 2 to 12 parts");
  if (!flat.some((p) => SOURCE.includes(p.type))) throw new DiagramError("a circuit needs a cell or battery");
  for (const p of flat) {
    if (!PART_TYPES.includes(p.type)) throw new DiagramError(`unknown part ${p.type}`);
    if (p.value !== undefined && !(p.value > 0)) throw new DiagramError("values must be positive");
    if (p.value !== undefined && !SOURCE.includes(p.type) && !RESISTIVE.includes(p.type)) throw new DiagramError(`a ${p.type} has no value`);
  }

  // Labels: given ones (short) or R1, R2…, unique.
  const used = new Set<string>();
  const counters: Record<string, number> = {};
  const labelOf = (p: CircuitPart) => {
    let l = (p.label ?? "").replace(/[^\w ΩµΩ.-]/g, "").slice(0, 8);
    if (!l) {
      const base = PART_LABEL[p.type];
      const n = (counters[base] = (counters[base] ?? 0) + 1);
      l = ["R", "M"].includes(base) || flat.filter((x) => PART_LABEL[x.type] === base).length > 1 ? `${base}${n}` : base;
    }
    if (used.has(l)) throw new DiagramError(`two parts are both called ${l}`);
    used.add(l);
    return l;
  };
  const labels = new Map<CircuitPart, string>();
  for (const p of flat) labels.set(p, labelOf(p));

  // Electrical solution when everything needed is known.
  const results: string[] = [];
  const readings = new Map<CircuitPart, string>();
  const open = flat.some((p) => p.type === "switch" && p.closed === false);
  const emf = flat.filter((p) => SOURCE.includes(p.type)).reduce((s, p) => s + (p.value ?? NaN), 0);
  const rOf = (p: CircuitPart) => (RESISTIVE.includes(p.type) ? p.value ?? NaN : 0);
  const hasDiode = flat.some((p) => p.type === "diode" || p.type === "led");
  const series = input.parts.filter((p): p is CircuitPart => !("parallel" in p));
  const sections = input.parts.filter((p): p is { parallel: CircuitPart[][] } => "parallel" in p);
  const branchR = (b: CircuitPart[]) => b.reduce((s, p) => s + rOf(p), 0);
  let total = series.reduce((s, p) => s + rOf(p), 0);
  for (const sec of sections) {
    const rs = sec.parallel.map(branchR);
    total += rs.some((r) => r === 0) ? 0 : 1 / rs.reduce((s, r) => s + 1 / r, 0);
  }
  const solvable = Number.isFinite(emf) && Number.isFinite(total) && total > 0 && !hasDiode;
  if (open) results.push("The switch is open: no current flows");
  else if (solvable) {
    const I = emf / total;
    results.push(`Total resistance ${fmt(total)} Ω`, `Current from the ${flat.some((p) => p.type === "battery") ? "battery" : "cell"} ${fmt(I)} A`);
    const currentIn = new Map<CircuitPart, number>();
    for (const p of series) currentIn.set(p, I);
    for (const sec of sections) {
      const rs = sec.parallel.map(branchR);
      const v = I / rs.reduce((s, r) => s + 1 / r, 0);
      sec.parallel.forEach((b, k) => b.forEach((p) => currentIn.set(p, v / rs[k])));
    }
    for (const p of flat) {
      if (p.type === "ammeter") readings.set(p, `${fmt(currentIn.get(p) ?? I)} A`);
      if (p.type === "voltmeter") {
        if (!p.across) throw new DiagramError("say which part a voltmeter is across");
        const target = flat.find((x) => labels.get(x) === p.across);
        if (!target) throw new DiagramError(`no part called ${p.across} for the voltmeter`);
        const v = SOURCE.includes(target.type) ? target.value ?? NaN : (currentIn.get(target) ?? I) * rOf(target);
        if (Number.isFinite(v)) readings.set(p, `${fmt(v)} V`);
      }
    }
  }

  const toRender = (p: CircuitPart): RenderPart => {
    const base = labels.get(p)!;
    const valueTag = p.value !== undefined ? (SOURCE.includes(p.type) ? ` ${fmt(p.value)} V` : ` ${fmt(p.value)} Ω`) : "";
    return {
      type: p.type,
      label: `${base}${valueTag}`.trim(),
      closed: p.type === "switch" ? p.closed !== false : undefined,
      reading: readings.get(p),
      across: p.type === "voltmeter" ? p.across : undefined,
    };
  };
  return {
    loop: input.parts.map((p) => ("parallel" in p ? { parallel: p.parallel.map((b) => b.map(toRender)) } : toRender(p))),
    results,
  };
}

/* ----------------------------------- lens ---------------------------------- */

export interface LensInput {
  type: "converging" | "diverging";
  /** Focal length (positive number, same unit as distances). */
  focal: number;
  /** Object distance from the lens. */
  object: number;
  /** Object height (default 1). */
  height?: number;
  unit?: string;
}

export interface LensRender {
  type: "converging" | "diverging";
  f: number;
  object: { x: number; h: number };
  /** null: the object is at the focal point, the rays come out parallel. */
  image: { x: number; h: number; real: boolean } | null;
  caption: string;
  unit: string;
}

export function buildLens(input: LensInput): LensRender {
  const unit = (input.unit ?? "cm").slice(0, 3);
  const f = input.focal;
  const u = input.object;
  const h = input.height ?? 1;
  if (!(f > 0) || !(u > 0) || !(h > 0)) throw new DiagramError("focal length, object distance and height must be positive");
  if (u > 10 * f || u < 0.1 * f) throw new DiagramError("keep the object between 0.1 and 10 focal lengths from the lens");
  const fs = input.type === "converging" ? f : -f;
  if (input.type === "converging" && Math.abs(u - f) < 1e-9) {
    return { type: input.type, f, object: { x: -u, h }, image: null, unit, caption: "Object at the focal point: the rays leave parallel, so no image forms" };
  }
  // 1/f = 1/u + 1/v (real is positive)
  const v = 1 / (1 / fs - 1 / u);
  const m = -v / u;
  const real = v > 0;
  const hi = m * h;
  const size = Math.abs(Math.abs(m) - 1) < 1e-9 ? "the same size" : Math.abs(m) > 1 ? "magnified" : "diminished";
  const caption = `Image: ${real ? "real" : "virtual"}, ${hi < 0 ? "inverted" : "upright"}, ${size}, ${fmt(Math.abs(v))} ${unit} from the lens${
    real ? " on the other side" : " on the same side as the object"
  } (magnification ${fmt(Math.abs(m))})`;
  return { type: input.type, f, object: { x: -u, h }, image: { x: r3(v), h: r3(hi), real }, caption, unit };
}

/* ----------------------------------- cells --------------------------------- */

export const CELL_PARTS = {
  animal: ["nucleus", "cell membrane", "cytoplasm", "mitochondria", "ribosomes"],
  plant: ["nucleus", "cell membrane", "cytoplasm", "mitochondria", "ribosomes", "cell wall", "chloroplasts", "vacuole"],
  bacterium: ["cell wall", "cell membrane", "cytoplasm", "ribosomes", "plasmid", "chromosomal DNA", "flagellum"],
} as const;
export type CellType = keyof typeof CELL_PARTS;

export function buildCell(input: { type: CellType; labels?: string[] }): { type: CellType; labels: string[] } {
  const allowed: readonly string[] = CELL_PARTS[input.type];
  const wanted = (input.labels?.length ? input.labels : allowed).map((l) => l.toLowerCase().trim());
  const alias: Record<string, string> = { mitochondrion: "mitochondria", ribosome: "ribosomes", chloroplast: "chloroplasts", membrane: "cell membrane", "permanent vacuole": "vacuole", dna: "chromosomal DNA", flagella: "flagellum", plasmids: "plasmid" };
  const out: string[] = [];
  for (const w of wanted) {
    const name = alias[w] ?? w;
    const found = allowed.find((a) => a.toLowerCase() === name.toLowerCase());
    if (!found) {
      if (input.type !== "plant" && (CELL_PARTS.plant as readonly string[]).includes(name)) throw new DiagramError(`${input.type === "animal" ? "an animal cell" : "a bacterium"} has no ${name}`);
      throw new DiagramError(input.type === "bacterium" && name === "nucleus" ? "a bacterium has no nucleus" : `${name} is not a part I can label on a ${input.type} cell`);
    }
    if (!out.includes(found)) out.push(found);
  }
  return { type: input.type, labels: out };
}

/* ----------------------------------- flows --------------------------------- */

export interface FlowInput {
  direction?: "down" | "right";
  nodes: { id: string; label: string; shape?: "box" | "round" | "diamond" }[];
  edges: { from: string; to: string; label?: string }[];
}

/** Mermaid source built here from checked nodes and edges, with every label escaped. */
export function buildFlow(input: FlowInput): { mermaid: string } {
  if (input.nodes.length < 2 || input.nodes.length > 12) throw new DiagramError("a flow chart has 2 to 12 boxes");
  if (input.edges.length < 1 || input.edges.length > 20) throw new DiagramError("a flow chart has 1 to 20 arrows");
  const ids = new Map<string, string>();
  input.nodes.forEach((n, i) => {
    if (ids.has(n.id)) throw new DiagramError(`two boxes are called ${n.id}`);
    ids.set(n.id, `n${i}`);
  });
  const esc = (s: string) =>
    s
      .replace(/[\r\n]+/g, " ")
      .replace(/["`<>{}[\]|#;\\]/g, "")
      .trim()
      .slice(0, 60);
  const lines = [`flowchart ${input.direction === "right" ? "LR" : "TD"}`];
  for (const n of input.nodes) {
    const label = esc(n.label);
    if (!label) throw new DiagramError("every box needs words");
    const id = ids.get(n.id)!;
    lines.push(n.shape === "diamond" ? `  ${id}{"${label}"}` : n.shape === "round" ? `  ${id}("${label}")` : `  ${id}["${label}"]`);
  }
  for (const e of input.edges) {
    const a = ids.get(e.from);
    const b = ids.get(e.to);
    if (!a || !b) throw new DiagramError(`an arrow points at a box that isn't there (${!a ? e.from : e.to})`);
    const label = e.label ? esc(e.label).slice(0, 30) : "";
    lines.push(label ? `  ${a} -->|"${label}"| ${b}` : `  ${a} --> ${b}`);
  }
  return { mermaid: lines.join("\n") };
}
