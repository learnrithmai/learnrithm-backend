import { describe, it, expect } from "vitest";
import { checkSteps, realRoots } from "../board/mathCheck";
import { parseLine, formatNumber } from "../board/mathExpr";
import { buildPlot } from "../board/plot";
import { buildGeometry, solveTriangle } from "../board/geometry";
import { parseCues, validateBeat } from "../board/validate";

describe("math steps", () => {
  it("accepts correct linear working and rejects a wrong step at the right line", () => {
    expect(checkSteps(["2x+3=11", "2x=8", "x=4"], "equation").ok).toBe(true);
    const bad = checkSteps(["2x+3=11", "2x=14", "x=7"], "equation");
    expect(bad.ok).toBe(false);
    expect(bad.badLine).toBe(1);
  });

  it("catches a dropped root and accepts 'or' answers", () => {
    expect(checkSteps(["x^2-5x+6=0", "(x-2)(x-3)=0", "x=2"], "equation").ok).toBe(false);
    expect(checkSteps(["x^2-5x+6=0", "(x-2)(x-3)=0", "x=2 or x=3"], "equation").ok).toBe(true);
  });

  it("handles double roots, rearranged formulas and inequalities", () => {
    expect(checkSteps(["x^2-4x+4=0", "(x-2)^2=0", "x=2"], "equation").ok).toBe(true);
    expect(checkSteps(["v=u+a t", "v-u=a t", "a=(v-u)/t"], "equation").ok).toBe(true);
    expect(checkSteps(["v=u+a t", "a=(v+u)/t"], "equation").ok).toBe(false);
    expect(checkSteps(["2x+1>5", "x>2"], "equation").ok).toBe(true);
    expect(checkSteps(["2x+1>5", "x<2"], "equation").ok).toBe(false);
    expect(checkSteps(["-2x>4", "x<-2"], "equation").ok).toBe(true);
    expect(checkSteps(["-2x>4", "x>-2"], "equation").ok).toBe(false);
  });

  it("checks expression chains and arithmetic", () => {
    expect(checkSteps(["(x+1)^2", "x^2+2x+1"], "expression").ok).toBe(true);
    expect(checkSteps(["(x+1)^2", "x^2+x+1"], "expression").ok).toBe(false);
    expect(checkSteps(["3*4=12"], "equation").ok).toBe(true);
    expect(checkSteps(["3*4=13"], "equation").ok).toBe(false);
    expect(checkSteps(["sin(30 deg)=1/2"], "equation").ok).toBe(true);
    expect(checkSteps(["sqrt(2)^2 = 2"], "equation").ok).toBe(true);
  });

  it("does not take a sign change across a pole for a root", () => {
    expect(realRoots((x) => 1 / x)).toEqual([]);
  });

  it("refuses anything that is not plain maths", () => {
    expect(() => parseLine("import('fs')")).toThrow();
    expect(() => parseLine("x = [1,2]")).toThrow();
    expect(() => parseLine("f(x) = x^2")).toThrow();
  });

  it("prints LaTeX from the parsed tree", () => {
    expect(parseLine("a=(v-u)/t").tex).toBe("a = \\frac{v-u}{t}");
    expect(parseLine("theta = 45 deg").tex).toBe("\\theta = 45^{\\circ}");
    expect(parseLine("x^2 <= 9").tex).toContain("\\le");
    // Brackets the model wrote must survive: (x-2)(x-3) is not x-2x-3.
    expect(parseLine("(x-2)(x-3)=0").tex).toBe("\\left(x-2\\right) \\left(x-3\\right) = 0");
    expect(parseLine("(2x+1)/(x-1)").tex).toBe("\\frac{2 x+1}{x-1}");
    expect(formatNumber(2.5)).toBe("2.5");
    expect(formatNumber(3.0000000001)).toBe("3");
  });
});

describe("plots", () => {
  it("computes roots, intercept and turning point itself", () => {
    const p = buildPlot({ functions: [{ expr: "x^2-4" }], x: [-4, 4], features: ["roots", "y_intercept", "turning_points"] });
    const labels = p.points.map((q) => q.label);
    expect(labels).toContain("(-2, 0)");
    expect(labels).toContain("(2, 0)");
    expect(labels).toContain("(0, -4)");
    expect(p.curves[0].segments.length).toBe(1);
  });

  it("breaks curves at asymptotes and never uses model numbers in labels", () => {
    const p = buildPlot({ functions: [{ expr: "1/x" }], x: [-5, 5], points: [{ x: 2, label: "y is 7" }] });
    expect(p.curves[0].segments.length).toBe(2);
    expect(p.points[0].label).toBe("(2, 0.5)");
  });

  it("refuses unknown letters", () => {
    expect(() => buildPlot({ functions: [{ expr: "a x^2" }] })).toThrow();
  });
});

describe("geometry", () => {
  it("solves SSS / SAS / ASA triangles and refuses impossible ones", () => {
    expect(solveTriangle({ a: 3, b: 4, c: 5 }).C).toBeCloseTo(90, 9);
    const sas = solveTriangle({ a: 5, c: 6, B: 60 });
    expect(sas.b).toBeCloseTo(Math.sqrt(31), 9);
    const asa = solveTriangle({ A: 30, B: 60, c: 10 });
    expect(asa.a).toBeCloseTo(5, 9);
    expect(() => solveTriangle({ a: 1, b: 2, c: 5 })).toThrow(/triangle inequality/);
    expect(() => solveTriangle({ A: 100, B: 90, c: 3 })).toThrow();
    expect(() => solveTriangle({ a: 3, b: 4, c: 5, C: 80 })).toThrow(/contradict/);
  });

  it("refuses the ambiguous SSA case", () => {
    expect(() => solveTriangle({ a: 4, b: 5, A: 40 })).toThrow(/ambiguous/);
  });

  it("labels lengths and angles measured from the solved figure", () => {
    const g = buildGeometry({
      unit: "cm",
      steps: [
        { triangle: "ABC", sides: { AB: 5, BC: 6 }, angles: { B: 60 } },
        { perpendicular: "D", from: "C", to: "AB" },
        { show_lengths: ["AB", "BC"] },
        { show_angles: ["ABC"] },
      ],
    });
    const ab = g.segments.find((s) => s.from === "A" && s.to === "B");
    expect(ab?.label).toBe("5 cm");
    expect(g.angles.find((a) => a.at === "B")?.label).toBe("60°");
    expect(g.angles.some((a) => a.at === "D" && a.right)).toBe(true);
    const D = g.points.find((p) => p.name === "D")!;
    const C = g.points.find((p) => p.name === "C")!;
    expect(D.x).toBeCloseTo(C.x, 6); // foot directly below C on the x-axis
  });

  it("refuses a segment whose stated length contradicts the figure", () => {
    expect(() =>
      buildGeometry({ steps: [{ triangle: "ABC", sides: { AB: 3, BC: 4, CA: 5 } }, { segment: "AB", length: 4 }] }),
    ).toThrow();
  });
});

describe("beats", () => {
  it("maps cue marks to word indices", () => {
    const { text, cues } = parseCues("Take two x plus three. [[1]]First, subtract three, [[2]] so two x is eight.");
    expect(text).toBe("Take two x plus three. First, subtract three, so two x is eight.");
    expect(cues.get(1)).toBe(5);
    expect(cues.get(2)).toBe(8);
  });

  it("keeps correct steps, drops wrong ones with a reason", () => {
    const v = validateBeat({
      say: "Let's solve it. [[1]]Subtract three. [[2]]Now look here.",
      board: [
        { op: "math", id: "s1", cue: 1, lines: ["2x+3=11", "2x=8", "x=4"] },
        { op: "math", id: "s2", cue: 1, lines: ["2x+3=11", "2x=14"] },
        { op: "mark", cue: 2, kind: "circle", target: "s1:2" },
        { op: "mark", cue: 2, kind: "circle", target: "nope" },
        { op: "text", id: "t1", text: "3 x 4 = 13" },
        { op: "draw_freehand", id: "z" },
      ],
    });
    expect(v.steps.map((s) => s.step.kind)).toEqual(["math", "mark"]);
    expect(v.steps[0].word).toBe(3);
    expect(v.steps[1].word).toBe(5);
    expect(v.dropped.map((d) => d.op)).toEqual(["math", "mark", "text", "draw_freehand"]);
    expect(v.dropped[0].reason).toMatch(/line 2/);
  });
});

describe("math written line by line", () => {
  it("adds each line at its own cue, checked as a whole", async () => {
    const { validateBeat } = await import("../board/validate");
    const v = validateBeat({
      say: "Start with [[1]]this. [[2]]Take three from both sides, [[3]]then halve it.",
      board: [{ op: "math", id: "m1", lines: ["2x + 3 = 11", "2x = 8", "x = 4"], cues: [1, 2, 3] }],
    });
    expect(v.steps.map((s) => [s.word, s.step.kind === "math" ? s.step.lines.length : 0])).toEqual([
      [2, 1],
      [3, 2],
      [8, 3],
    ]);
    // A wrong line anywhere: nothing is written.
    const bad = validateBeat({ say: "[[1]]a [[2]]b", board: [{ op: "math", id: "m2", lines: ["2x = 8", "x = 5"], cues: [1, 2] }] });
    expect(bad.steps).toHaveLength(0);
    // Lines sharing a cue appear together.
    const same = validateBeat({ say: "[[1]]all of it", board: [{ op: "math", id: "m3", lines: ["2x = 8", "x = 4"], cues: [1, 1] }] });
    expect(same.steps.map((s) => (s.step.kind === "math" ? s.step.lines.length : 0))).toEqual([2]);
  });
});
