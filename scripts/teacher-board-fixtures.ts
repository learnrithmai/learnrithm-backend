/**
 * Writes the AI Teacher board lab's demo beats (web: src/components/teacher/board/__fixtures__/demo-beats.json)
 * by running them through the real validator, so the lab shows exactly what the server sends.
 *
 *   npx tsx scripts/teacher-board-fixtures.ts ../learnrithm-ai-teacher-frontend/src/components/teacher/board/__fixtures__/demo-beats.json
 *   npx tsx scripts/teacher-board-fixtures.ts --science ../learnrithm-ai-teacher-frontend/src/components/teacher/board/__fixtures__/science-beats.json
 */
import fs from "fs";
import { validateBeat } from "../src/services/teacher/board/validate";

const beats = [
  {
    say: "Today we solve a linear equation. [[1]]Here it is: two x plus three equals eleven. [[2]]Take three from both sides, so two x equals eight. [[3]]Then divide by two: x equals four.",
    board: [
      { op: "text", id: "t1", style: "title", text: "Solving linear equations" },
      { op: "math", id: "s1", lines: ["2x + 3 = 11", "2x = 8", "x = 4"], notes: ["", "subtract 3", "divide by 2"], cues: [1, 2, 3] },
    ],
  },
  {
    say: "Notice [[1]]this last line. [[2]]That is our answer.",
    board: [
      { op: "mark", cue: 1, kind: "circle", target: "s1:2", note: "answer" },
      { op: "mark", cue: 2, kind: "tick", target: "s1:2" },
    ],
  },
  {
    say: "Now a quadratic. [[1]]Factorise it, [[2]]then read off both roots from the graph.",
    board: [
      { op: "math", id: "q1", cue: 1, lines: ["x^2 - 5x + 6 = 0", "(x - 2)(x - 3) = 0", "x = 2 or x = 3"] },
      { op: "plot", id: "p1", cue: 2, functions: [{ expr: "x^2 - 5x + 6" }], x: [-1, 6], features: ["roots", "turning_points"] },
      { op: "mark", cue: 2, kind: "underline", target: "q1:1" },
    ],
  },
  {
    say: "Here is a triangle with AB five centimetres, BC six, and angle B sixty degrees. [[1]]Now drop a perpendicular from C.",
    board: [
      {
        op: "geometry",
        id: "g1",
        unit: "cm",
        steps: [{ triangle: "ABC", sides: { AB: 5, BC: 6 }, angles: { B: 60 } }, { show_lengths: ["AB", "BC"] }, { show_angles: ["ABC"] }],
      },
      {
        op: "geometry",
        id: "g1",
        cue: 1,
        unit: "cm",
        steps: [
          { triangle: "ABC", sides: { AB: 5, BC: 6 }, angles: { B: 60 } },
          { perpendicular: "D", from: "C", to: "AB" },
          { show_lengths: ["AB", "BC", "CD"] },
          { show_angles: ["ABC"] },
        ],
      },
    ],
  },
  {
    say: "Compare a curve with a straight line. Where do they cross the x axis?",
    board: [
      { op: "plot", id: "p2", functions: [{ expr: "sin(x)", label: "sine" }, { expr: "x/3" }], x: [-6.3, 6.3], features: ["roots"] },
      // Deliberately wrong: the validator drops it, so it never reaches the board.
      { op: "math", id: "bad", lines: ["2x + 3 = 11", "2x = 14"] },
    ],
  },
  {
    say: "A circle of radius three, [[1]]and one radius drawn in.",
    board: [
      { op: "geometry", id: "g2", steps: [{ point: "O", at: [0, 0] }, { circle: "c", center: "O", radius: 3 }] },
      {
        op: "geometry",
        id: "g2",
        cue: 1,
        steps: [{ point: "O", at: [0, 0] }, { circle: "c", center: "O", radius: 3 }, { segment: "OA", length: 3, angle: 30 }, { show_lengths: ["OA"] }],
      },
    ],
  },
];

/** Science parts (chemistry, physics, biology, flows): written with --science. */
const scienceBeats = [
  {
    say: "Hydrogen burns in oxygen. [[1]]Here is the balanced equation.",
    board: [
      { op: "text", id: "t1", style: "title", text: "Science on the board" },
      { op: "chem", id: "c1", cue: 1, equation: "2H2(g) + O2(g) -> 2H2O(l)" },
    ],
  },
  {
    say: "Now you balance this one. [[1]]Aluminium burning.",
    board: [{ op: "chem", id: "c2", cue: 1, equation: "Al + O2 -> Al2O3", skeleton: true }],
  },
  {
    say: "This is [[1]]ethanol, the alcohol in drinks.",
    board: [{ op: "molecule", id: "s1", cue: 1, smiles: "CCO", name: "ethanol" }],
  },
  {
    say: "A box pushed along the floor. [[1]]Four forces act on it.",
    board: [
      {
        op: "forces", id: "f1", cue: 1, object: "box", surface: "floor",
        forces: [
          { name: "push", direction: "right", size: 30 }, { name: "friction", direction: "left", size: 10 },
          { name: "weight", direction: "down", size: 50 }, { name: "normal", direction: "up", size: 50 },
        ],
      },
    ],
  },
  {
    say: "A block resting on a slope. [[1]]Weight, the normal force and friction.",
    board: [
      { op: "forces", id: "f2", cue: 1, object: "box", surface: "slope", angle: 30, forces: [{ name: "weight", direction: "down" }, { name: "normal", direction: "perpendicular" }, { name: "friction", direction: "up_slope" }] },
    ],
  },
  {
    say: "A circuit with a [[1]]resistor in series and two in parallel.",
    board: [
      {
        op: "circuit", id: "e1", cue: 1,
        parts: [
          { type: "battery", value: 12 }, { type: "switch" }, { type: "resistor", value: 2, label: "R1" },
          { parallel: [[{ type: "resistor", value: 6, label: "R2" }, { type: "ammeter", label: "A2" }], [{ type: "lamp", value: 3, label: "L1" }]] },
          { type: "ammeter", label: "A1" }, { type: "voltmeter", across: "R1" },
        ],
      },
    ],
  },
  {
    say: "A converging lens. [[1]]The object is thirty centimetres away.",
    board: [{ op: "lens", id: "l1", cue: 1, type: "converging", focal: 10, object: 30, height: 4, unit: "cm" }],
  },
  {
    say: "And a magnifying glass: [[1]]the object inside the focal length.",
    board: [{ op: "lens", id: "l2", cue: 1, type: "converging", focal: 10, object: 6, height: 2, unit: "cm" }],
  },
  {
    say: "Here is [[1]]a plant cell.",
    board: [{ op: "cell", id: "b1", cue: 1, type: "plant", labels: ["cell wall", "cell membrane", "nucleus", "chloroplasts", "vacuole", "mitochondria", "cytoplasm", "ribosomes"] }],
  },
  {
    say: "Compare [[1]]an animal cell.",
    board: [{ op: "cell", id: "b2", cue: 1, type: "animal" }],
  },
  {
    say: "And [[1]]a bacterium.",
    board: [{ op: "cell", id: "b3", cue: 1, type: "bacterium" }],
  },
  {
    say: "Finally, [[1]]the water cycle.",
    board: [
      {
        op: "flow", id: "w1", cue: 1, direction: "right",
        nodes: [
          { id: "e", label: "Evaporation" }, { id: "c", label: "Condensation" }, { id: "p", label: "Precipitation" }, { id: "r", label: "Collection", shape: "round" },
        ],
        edges: [{ from: "e", to: "c", label: "vapour rises and cools" }, { from: "c", to: "p" }, { from: "p", to: "r" }, { from: "r", to: "e", label: "sun heats" }],
      },
    ],
  },
];

const science = process.argv.includes("--science");
const known = new Set<string>();
const out = (science ? scienceBeats : beats).map((b) => validateBeat(b, known));
const target = process.argv.filter((a) => !a.startsWith("--"))[2];
if (!target) throw new Error("pass the output path");
fs.writeFileSync(target, JSON.stringify(out));
for (const [i, o] of out.entries()) {
  if (o.dropped.length) console.log(`beat ${i}: dropped`, o.dropped);
}
console.log(`wrote ${target} (${fs.statSync(target).size} bytes)`);
