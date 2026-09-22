/**
 * indiaEntrance ingester unit tests — pure converter + gate coverage, no DB.
 *
 *  - MathJax-SVG → linear text: plain mi/mn/mo runs, fractions (the <rect>
 *    bar separates numerator/denominator), radicals, superscripts, and the
 *    Mathematical-Alphanumeric → ASCII fold (italic 𝑥 → x, Planck ℎ → h).
 *  - HTML → text: entity decoding, table flattening (Match-List layouts),
 *    <img> markers for the figure-ref gate, empty-math markers for the
 *    math-unrenderable gate.
 *  - compressPaperKey: ExamSide paper keys → short sourceRef tags.
 *  - buildRow gates: non-mcq / multi-answer / no-answer-key / figure-ref
 *    rejections and a clean accept path.
 */
import { describe, expect, it } from "vitest";
import {
  examsideHtmlToText,
  hasImageMarker,
  hasInvalidUtf16,
  hasUnrenderedMath,
  mathJaxContainerToText,
  sanitizeForBson,
} from "@/services/examBank/ingest/indiaEntranceHtml";
import {
  EXAMS,
  buildIndiaEntranceRow,
  compressPaperKey,
} from "@/services/examBank/ingest/indiaEntrance";
import type { ExamsideQuestion } from "@/services/examBank/ingest/indiaEntranceExamside";

function svgContainer(mml: string): string {
  return `<mjx-container class="MathJax" jax="SVG" overflow="overflow"><svg xmlns="http://www.w3.org/2000/svg"><g data-mml-node="math">${mml}</g></svg></mjx-container>`;
}

function g(kind: string, inner: string): string {
  return `<g data-mml-node="${kind}">${inner}</g>`;
}

function use(code: string): string {
  return `<use data-c="${code}" xlink:href="#MJX-TEX-N-${code}"></use>`;
}

describe("mathJaxContainerToText", () => {
  it("renders identifier/number/operator runs", () => {
    const container = svgContainer(`${g("mi", use("1D465"))}${g("mo", use("3D"))}${g("mn", use("32"))}`);
    expect(mathJaxContainerToText(container)).toBe("x=2");
  });

  it("folds Mathematical Alphanumeric symbols to ASCII (italic + Planck h)", () => {
    const container = svgContainer(`${g("mi", use("1D465"))}${g("mi", use("210E"))}${g("mi", use("1D434"))}`);
    expect(mathJaxContainerToText(container)).toBe("xhA");
  });

  it("renders real-shape fractions (sides wrapped, bar rect AFTER both)", () => {
    // MathJax emits: mfrac > [TeXAtom(num), TeXAtom(den)], <rect> last.
    const num = `<g data-mml-node="TeXAtom" data-mjx-texclass="ORD">${g("mi", use("1D456"))}${g("mo", use("2B"))}${g("mi", use("1D457"))}</g>`;
    const den = `<g data-mml-node="TeXAtom" data-mjx-texclass="ORD">${g("msqrt", `${g("mo", use("221A"))}<g>${g("mn", use("32"))}</g><rect></rect>`)}</g>`;
    const mfrac = `<g data-mml-node="mfrac">${num}${den}<rect width="4572" height="60"></rect></g>`;
    expect(mathJaxContainerToText(svgContainer(mfrac))).toBe("(i+j)/(√(2))");
  });

  it("renders simple digit fractions without parens", () => {
    const mfrac = `<g data-mml-node="mfrac">${g("mn", use("31"))}${g("mn", use("32"))}<rect></rect></g>`;
    expect(mathJaxContainerToText(svgContainer(mfrac))).toBe("1/2");
  });

  it("falls back to the bar split for unwrapped sides", () => {
    const mfrac = `<g data-mml-node="mfrac">${g("mn", use("31"))}<rect></rect>${g("mn", use("32"))}</g>`;
    expect(mathJaxContainerToText(svgContainer(mfrac))).toBe("1/2");
  });

  it("renders superscripts as base^(exp)", () => {
    const msup = `<g data-mml-node="msup">${g("mi", use("1D465"))}${g("mn", use("32"))}</g>`;
    expect(mathJaxContainerToText(svgContainer(msup))).toBe("x^(2)");
  });

  it("returns empty string for a graphics-only container", () => {
    const container = `<mjx-container><svg><path d="M0 0"></path></svg></mjx-container>`;
    expect(mathJaxContainerToText(container)).toBe("");
  });
});

describe("examsideHtmlToText", () => {
  it("decodes entities and strips tags", () => {
    expect(examsideHtmlToText("<p>Planck&rsquo;s&nbsp;constant &amp; h</p>")).toBe("Planck’s constant & h");
  });

  it("flattens match-list tables to row text", () => {
    const html =
      "<table><tr><td>A.</td><td>Rhizopus</td><td>I.</td><td>Mushroom</td></tr>" +
      "<tr><td>B.</td><td>Ustilago</td><td>II.</td><td>Smut fungus</td></tr></table>";
    expect(examsideHtmlToText(html)).toBe("A. Rhizopus I. Mushroom; B. Ustilago II. Smut fungus");
  });

  it("leaves an <img> marker for the figure gate", () => {
    const text = examsideHtmlToText('<p>In the given figure <img src="x.png" alt="fig"></p>');
    expect(hasImageMarker(text)).toBe(true);
  });

  it("marks empty math containers as unrendered", () => {
    const text = examsideHtmlToText("<p>The value of <mjx-container><svg><path/></svg></mjx-container> is:</p>");
    expect(hasUnrenderedMath(text)).toBe(true);
  });

  it("converts inline math to text", () => {
    const html = `<p>If ${svgContainer(`${g("mi", use("1D465"))}${g("mo", use("3D"))}${g("mn", use("35"))}`)} then find x.</p>`;
    expect(examsideHtmlToText(html)).toBe("If x=5 then find x.");
  });
});

describe("sanitizeForBson", () => {
  it("replaces lone surrogates with U+FFFD but keeps valid pairs", () => {
    // Build via code points so this source file stays valid UTF-8 itself.
    const loneHigh = String.fromCodePoint(0xd83d); // no low half
    const loneLow = String.fromCodePoint(0xde48);
    const pair = "📈"; // valid surrogate pair in UTF-16
    const out = sanitizeForBson(`a${loneHigh}b${loneLow}c${pair}d`);
    expect(out).toBe(`a�b�c${pair}d`);
    expect(hasInvalidUtf16(out)).toBe(false);
  });

  it("strips C0/C1 control characters except tab and newline", () => {
    const input = `x${String.fromCodePoint(1)}y${String.fromCodePoint(127)}z${String.fromCodePoint(155)}w`;
    expect(sanitizeForBson(input)).toBe("xyzw");
    expect(sanitizeForBson("a\tb\nc")).toBe("a b c"); // collapsed to spaces
  });

  it("flags unsanitized strings containing lone surrogates", () => {
    expect(hasInvalidUtf16(`ok ${String.fromCodePoint(0xd800)} bad`)).toBe(true);
    expect(hasInvalidUtf16("plain text 🧪")).toBe(false);
  });
});

describe("compressPaperKey", () => {
  it("compresses JEE shift keys", () => {
    expect(compressPaperKey("jee-main-2024-online-27th-january-morning-shift")).toBe("jeemain-2024-jan27-s1");
    expect(compressPaperKey("jee-main-2020-online-9th-january-evening-slot")).toBe("jeemain-2020-jan9-s2");
    expect(compressPaperKey("jee-main-2018-offline")).toBe("jeemain-2018-offline");
  });

  it("compresses NEET paper keys", () => {
    expect(compressPaperKey("neet-2024")).toBe("neet-2024");
    expect(compressPaperKey("neet-2022-phase-2")).toBe("neet-2022-p2");
    expect(compressPaperKey("neet-2024-re-examination")).toBe("neet-2024-re");
  });
});

function fakeQuestion(overrides: Partial<ExamsideQuestion>): ExamsideQuestion {
  return {
    question_id: "q1",
    paperId: "neet-2024",
    paperTitle: "NEET 2024",
    year: 2024,
    subject: "biology",
    type: "mcq",
    difficulty: "easy",
    isOutOfSyllabus: false,
    isBonus: false,
    content: "<p>Lecithin is an example of:</p>",
    options: [
      { identifier: "A", content: "Amino acids" },
      { identifier: "B", content: "Phospholipids" },
      { identifier: "C", content: "Glycerides" },
      { identifier: "D", content: "Carbohydrates" },
    ],
    correctIdentifiers: ["B"],
    explanation: "<p>Lecithin is a phospholipid.</p>",
    comprehension: null,
    direction: null,
    ...overrides,
  };
}

describe("buildIndiaEntranceRow gates", () => {
  const exam = EXAMS.find((candidate) => candidate.slug === "neet-ug");
  if (!exam) throw new Error("neet-ug spec missing");

  it("accepts a clean question and joins the key", () => {
    const built = buildIndiaEntranceRow(exam, fakeQuestion({}), 12);
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.row.correctAnswer).toBe("Phospholipids");
      expect(built.row.subjectId).toBe("biology");
      expect(built.row.year).toBe("2024");
      expect(built.row.sourceRef).toBe("neet-2024#q12");
      expect(built.row.explanation).toContain("phospholipid");
    }
  });

  it("rejects non-mcq (JEE numerical-value items)", () => {
    const built = buildIndiaEntranceRow(exam, fakeQuestion({ type: "nat" }), 1);
    expect(built).toEqual({ ok: false, reason: "non-mcq" });
  });

  it("rejects multi-select answers", () => {
    const built = buildIndiaEntranceRow(exam, fakeQuestion({ correctIdentifiers: ["A", "B"] }), 1);
    expect(built).toEqual({ ok: false, reason: "multi-answer" });
  });

  it("rejects missing answer keys (bonus/dropped)", () => {
    const built = buildIndiaEntranceRow(exam, fakeQuestion({ correctIdentifiers: [] }), 1);
    expect(built).toEqual({ ok: false, reason: "no-answer-key" });
  });

  it("rejects figure-dependent questions", () => {
    const built = buildIndiaEntranceRow(exam, fakeQuestion({ content: "<p>In the figure <img src=\"f.png\"></p>" }), 1);
    expect(built).toEqual({ ok: false, reason: "figure-ref" });
  });

  it("maps digit identifiers to option letters", () => {
    const built = buildIndiaEntranceRow(
      exam,
      fakeQuestion({
        options: [
          { identifier: "1", content: "Amino acids" },
          { identifier: "2", content: "Phospholipids" },
          { identifier: "3", content: "Glycerides" },
          { identifier: "4", content: "Carbohydrates" },
        ],
        correctIdentifiers: ["2"],
      }),
      1
    );
    expect(built.ok).toBe(true);
    if (built.ok) expect(built.row.correctAnswer).toBe("Phospholipids");
  });

  it("rejects a correct identifier that matches no option", () => {
    const built = buildIndiaEntranceRow(exam, fakeQuestion({ correctIdentifiers: ["E"] }), 1);
    expect(built).toEqual({ ok: false, reason: "answer-identifier-mismatch" });
  });
});
