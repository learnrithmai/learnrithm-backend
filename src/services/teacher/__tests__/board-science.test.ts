import { describe, expect, it } from "vitest";

import { balance, buildChemEquation, buildMolecule, checkBalance, parseEquation, parseFormula } from "../board/chem";
import { buildCell, buildCircuit, buildFlow, buildForces, buildLens } from "../board/diagram";
import { validateBeat } from "../board/validate";

describe("formulas", () => {
  it("counts atoms through brackets, hydrates and charges", () => {
    expect(parseFormula("Ca(OH)2").atoms).toEqual({ Ca: 1, O: 2, H: 2 });
    expect(parseFormula("CuSO4.5H2O").atoms).toEqual({ Cu: 1, S: 1, O: 9, H: 10 });
    expect(parseFormula("[Fe(CN)6]^3-")).toMatchObject({ atoms: { Fe: 1, C: 6, N: 6 }, charge: -3 });
    expect(parseFormula("SO4^{2-}(aq)")).toMatchObject({ charge: -2, state: "aq", text: "SO4^2-" });
    expect(parseFormula("Fe3+").charge).toBe(3);
    expect(parseFormula("Na+").charge).toBe(1);
    expect(parseFormula("e-").charge).toBe(-1);
  });
  it("refuses things that are not elements", () => {
    expect(() => parseFormula("Xy2")).toThrow(/not an element/);
    expect(() => parseFormula("Ca(OH2")).toThrow(/brackets/);
  });
});

describe("chemical equations", () => {
  it("accepts balanced equations, including ionic ones", () => {
    expect(buildChemEquation({ equation: "2H2 + O2 -> 2H2O" })).toMatchObject({ balanced: true, tex: "\\ce{2 H2 + O2 -> 2 H2O}" });
    expect(buildChemEquation({ equation: "CH4 + 2O2 -> CO2 + 2H2O" }).check).toBe("Balanced: 1 C, 4 H, 4 O on each side");
    expect(buildChemEquation({ equation: "Ag+(aq) + Cl-(aq) -> AgCl(s)" }).balanced).toBe(true);
    expect(buildChemEquation({ equation: "N2 + 3H2 <=> 2NH3" }).tex).toContain("<=>");
    expect(buildChemEquation({ equation: "Zn -> Zn2+ + 2e-" }).balanced).toBe(true);
  });

  it("refuses an unbalanced equation and gives the balanced one", () => {
    expect(() => buildChemEquation({ equation: "H2 + O2 -> H2O" })).toThrow(/Balanced it is: 2 H2 \+ O2 -> 2 H2O/);
    expect(() => buildChemEquation({ equation: "C3H8 + O2 -> CO2 + H2O" })).toThrow(/C3H8 \+ 5 O2 -> 3 CO2 \+ 4 H2O/);
    // charge must balance too
    expect(() => buildChemEquation({ equation: "Fe3+ + e- -> Fe" })).toThrow(/not balanced/);
  });

  it("draws a skeleton for the student to balance, without coefficients", () => {
    const r = buildChemEquation({ equation: "Al + O2 -> Al2O3", skeleton: true });
    expect(r).toMatchObject({ balanced: false, tex: "\\ce{Al + O2 -> Al2O3}" });
    expect(balance(parseEquation("Al + O2 -> Al2O3"))).toEqual([4, 3, 2]);
  });

  it("checks balance exactly", () => {
    expect(checkBalance(parseEquation("2Na + Cl2 -> 2NaCl")).balanced).toBe(true);
    expect(checkBalance(parseEquation("Na + Cl2 -> NaCl")).differences).toEqual({ Cl: [2, 1] });
  });
});

describe("molecules (SMILES)", () => {
  it("computes the formula and molar mass", () => {
    expect(buildMolecule({ smiles: "CCO" })).toMatchObject({ formula: "C2H6O", molarMass: 46.07 });
    expect(buildMolecule({ smiles: "c1ccccc1" }).formula).toBe("C6H6");
    expect(buildMolecule({ smiles: "CC(=O)O" }).formula).toBe("C2H4O2");
    expect(buildMolecule({ smiles: "C1=CC=CC=C1" }).formula).toBe("C6H6");
    expect(buildMolecule({ smiles: "n1ccccc1" }).formula).toBe("C5H5N");
    expect(buildMolecule({ smiles: "c1cc[nH]c1" }).formula).toBe("C4H5N");
    expect(buildMolecule({ smiles: "[NH4+]" }).formula).toBe("H4N^+");
    expect(buildMolecule({ smiles: "O=C=O" }).formula).toBe("CO2");
    expect(buildMolecule({ smiles: "CC(C)(C)Cl" }).formula).toBe("C4H9Cl");
  });
  it("refuses impossible structures", () => {
    expect(() => buildMolecule({ smiles: "C(C)(C)(C)(C)C" })).toThrow(/cannot make 5 bonds/);
    expect(() => buildMolecule({ smiles: "C1CC" })).toThrow(/ring is not closed/);
    expect(() => buildMolecule({ smiles: "CC(C" })).toThrow(/unbalanced/);
    expect(() => buildMolecule({ smiles: "Na" })).toThrow(/brackets/);
  });
});

describe("forces", () => {
  it("draws arrows to scale and computes the resultant", () => {
    const r = buildForces({ surface: "floor", forces: [{ name: "push", direction: "right", size: 30 }, { name: "friction", direction: "left", size: 10 }, { name: "weight", direction: "down", size: 50 }, { name: "normal", direction: "up", size: 50 }] });
    expect(r.resultant).toBe("Resultant force 20 N to the right");
    expect(r.arrows.find((a) => a.label === "Weight 50 N")!.length).toBe(1);
    expect(r.arrows.find((a) => a.label === "Friction 10 N")!.length).toBe(0.35);
  });
  it("knows balanced forces and slopes", () => {
    expect(buildForces({ forces: [{ name: "lift", direction: "up", size: 5 }, { name: "weight", direction: "down", size: 5 }] }).resultant).toBe("Balanced: resultant force 0 N");
    const slope = buildForces({ surface: "slope", angle: 30, forces: [{ name: "friction", direction: "up_slope" }, { name: "normal", direction: "perpendicular" }, { name: "weight", direction: "down" }] });
    expect(slope.arrows.map((a) => a.angle)).toEqual([30, 120, 270]);
    expect(slope.resultant).toBeNull();
    expect(() => buildForces({ forces: [{ name: "friction", direction: "up_slope" }] })).toThrow(/needs a slope/);
  });
});

describe("circuits", () => {
  it("computes the current and meter readings", () => {
    const r = buildCircuit({
      parts: [
        { type: "battery", value: 12 },
        { type: "resistor", value: 2, label: "R1" },
        { parallel: [[{ type: "resistor", value: 6, label: "R2" }, { type: "ammeter", label: "A2" }], [{ type: "resistor", value: 3, label: "R3" }]] },
        { type: "ammeter", label: "A1" },
        { type: "voltmeter", across: "R1" },
      ],
    });
    expect(r.results).toEqual(["Total resistance 4 Ω", "Current from the battery 3 A"]);
    const flat = r.loop.flatMap((p) => ("parallel" in p ? p.parallel.flat() : [p]));
    expect(flat.find((p) => p.label === "A1")!.reading).toBe("3 A");
    expect(flat.find((p) => p.label === "A2")!.reading).toBe("1 A");
    expect(flat.find((p) => p.type === "voltmeter")!.reading).toBe("6 V");
  });
  it("shows no current with an open switch, and no numbers when values are missing", () => {
    expect(buildCircuit({ parts: [{ type: "cell", value: 1.5 }, { type: "switch", closed: false }, { type: "lamp", value: 3 }] }).results).toEqual(["The switch is open: no current flows"]);
    const r = buildCircuit({ parts: [{ type: "cell" }, { type: "lamp" }, { type: "ammeter" }] });
    expect(r.results).toEqual([]);
  });
  it("refuses circuits that make no sense", () => {
    expect(() => buildCircuit({ parts: [{ type: "lamp" }, { type: "switch" }] })).toThrow(/needs a cell/);
    expect(() => buildCircuit({ parts: [{ type: "cell" }, { type: "voltmeter", across: "R9", value: 3 }] })).toThrow(/has no value/);
  });
});

describe("lens", () => {
  it("finds the image with the lens formula", () => {
    expect(buildLens({ type: "converging", focal: 10, object: 30 }).caption).toBe(
      "Image: real, inverted, diminished, 15 cm from the lens on the other side (magnification 0.5)",
    );
    expect(buildLens({ type: "converging", focal: 10, object: 5 }).caption).toMatch(/^Image: virtual, upright, magnified, 10 cm/);
    expect(buildLens({ type: "converging", focal: 10, object: 20 }).caption).toMatch(/the same size, 20 cm/);
    expect(buildLens({ type: "diverging", focal: 10, object: 10 }).caption).toMatch(/^Image: virtual, upright, diminished, 5 cm/);
    expect(buildLens({ type: "converging", focal: 10, object: 10 }).image).toBeNull();
  });
});

describe("cells", () => {
  it("labels only real parts", () => {
    expect(buildCell({ type: "plant", labels: ["Chloroplast", "nucleus"] }).labels).toEqual(["chloroplasts", "nucleus"]);
    expect(() => buildCell({ type: "animal", labels: ["chloroplasts"] })).toThrow(/an animal cell has no chloroplasts/);
    expect(() => buildCell({ type: "bacterium", labels: ["nucleus"] })).toThrow(/a bacterium has no nucleus/);
  });
});

describe("flow", () => {
  it("builds escaped Mermaid from checked boxes and arrows", () => {
    const { mermaid } = buildFlow({ nodes: [{ id: "a", label: 'Evaporate "water"' }, { id: "b", label: "Is it cold?", shape: "diamond" }], edges: [{ from: "a", to: "b", label: "rises" }] });
    expect(mermaid).toBe('flowchart TD\n  n0["Evaporate water"]\n  n1{"Is it cold?"}\n  n0 -->|"rises"| n1');
    expect(() => buildFlow({ nodes: [{ id: "a", label: "x" }, { id: "b", label: "y" }], edges: [{ from: "a", to: "z" }] })).toThrow(/isn't there/);
  });
});

describe("validateBeat with science steps", () => {
  it("draws checked steps and drops wrong ones with a reason", () => {
    const v = validateBeat({
      say: "Here is the [[1]]reaction and [[2]]ethanol.",
      board: [
        { op: "chem", id: "c1", cue: 1, equation: "H2 + O2 -> H2O" },
        { op: "molecule", id: "s1", cue: 2, smiles: "CCO", name: "ethanol" },
        { op: "cell", id: "b1", type: "animal" },
      ],
    });
    expect(v.steps.map((s) => s.step.kind)).toEqual(["cell", "molecule"]);
    expect(v.dropped[0]).toMatchObject({ op: "chem", id: "c1" });
    expect(v.dropped[0].reason).toContain("2 H2 + O2 -> 2 H2O");
  });
});
