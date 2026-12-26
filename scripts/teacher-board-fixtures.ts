/**
 * Writes the AI Teacher board lab's demo beats (web: src/components/teacher/board/__fixtures__/demo-beats.json)
 * by running them through the real validator, so the lab shows exactly what the server sends.
 *
 *   npx tsx scripts/teacher-board-fixtures.ts ../learnrithm-ai-teacher-frontend/src/components/teacher/board/__fixtures__/demo-beats.json
 */
import fs from "fs";
import { validateBeat } from "../src/services/teacher/board/validate";

const beats = [
  {
    say: "Today we solve a linear equation. [[1]]Here it is: two x plus three equals eleven.",
    board: [
      { op: "text", id: "t1", style: "title", text: "Solving linear equations" },
      { op: "math", id: "s1", cue: 1, lines: ["2x + 3 = 11", "2x = 8", "x = 4"], notes: ["", "subtract 3", "divide by 2"] },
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

const known = new Set<string>();
const out = beats.map((b) => validateBeat(b, known));
const target = process.argv[2];
if (!target) throw new Error("pass the output path");
fs.writeFileSync(target, JSON.stringify(out));
for (const [i, o] of out.entries()) {
  if (o.dropped.length) console.log(`beat ${i}: dropped`, o.dropped);
}
console.log(`wrote ${target} (${fs.statSync(target).size} bytes)`);
