/**
 * Unit tests for the ENEM ingester's pure parsing layers — gabarito row
 * formats across the INEP naming eras, the per-prova subject-range
 * instructions, the Portuguese encoding gate (the 2010 CID-cipher family
 * must be rejected) and the block parser's option-run recovery.
 */
import { describe, expect, it } from "vitest";
import {
  enemGateAndBuild,
  enemParseGabarito,
  enemParseProva,
  enemParseSubjectRanges,
  enemTextEncodingOk,
  type EnemGabaritoKey,
} from "@/services/examBank/ingest/enem";
import type { SubjectId } from "@/services/examBank/ingest/enem";

const good = "A prova de Ciências da Natureza contém questões sobre Meio Ambiente "
  .repeat(120); // > 2000 letters, accented, lowercase-dominant

describe("enemParseGabarito", () => {
  it("parses single-column rows (2011/2015/2020+ style)", () => {
    const text = ["QUESTÃO \tGABARITO", "1 \tE", "2 \tD", "90\tA", "prose noise here"].join("\n");
    const keys = enemParseGabarito(text);
    expect(keys.get(1)?.letter).toBe("E");
    expect(keys.get(2)?.letter).toBe("D");
    expect(keys.get(90)?.letter).toBe("A");
    expect(keys.size).toBe(3);
  });

  it("parses two-column rows (2012–2014 style)", () => {
    const text = ["01 \tE \t46 \tB", "02 \tA \t47 \tA"].join("\n");
    const keys = enemParseGabarito(text);
    expect(keys.get(1)?.letter).toBe("E");
    expect(keys.get(2)?.letter).toBe("A");
    expect(keys.get(46)?.letter).toBe("B");
    expect(keys.get(47)?.letter).toBe("A");
  });

  it("captures dual INGLÊS/ESPANHOL letters (2017+ day 1, Q1–5)", () => {
    const text = ["1 \tC \tD", "2 \tA \tD", "6 \tE"].join("\n");
    const keys = enemParseGabarito(text);
    expect(keys.get(1)).toMatchObject<EnemGabaritoKey>({ letter: "C", ingles: "C", espanhol: "D" });
    expect(keys.get(6)?.letter).toBe("E");
  });

  it("keeps only the first caderno column in firstPairOnly mode (2009)", () => {
    const text = ["1 C 1 D 1 A 1 B", "91 D 91 A 91 A 91 A"].join("\n");
    const keys = enemParseGabarito(text, true);
    expect(keys.get(1)?.letter).toBe("C"); // Caderno 1, not the Rosa column
    expect(keys.get(91)?.letter).toBe("D"); // Caderno 5
    expect(keys.size).toBe(2);
  });

  it("marks annulled questions and never invents a letter", () => {
    const text = ["101 \tC", "102 \tAnulado", "103"].join("\n");
    const keys = enemParseGabarito(text);
    expect(keys.get(101)?.letter).toBe("C");
    expect(keys.get(102)).toMatchObject<EnemGabaritoKey>({ annulled: true, letter: "" });
    expect(keys.has(103)).toBe(false);
  });
});

describe("enemParseSubjectRanges", () => {
  it("reads the classic instruction phrasing (2009–2015)", () => {
    const lines = [
      "a) as questões de número 1 a 45 são relativas à área de",
      "Ciências Humanas e suas Tecnologias;",
      "b) as questões de número 46 a 90 são relativas à área de",
      "Ciências da Natureza e suas Tecnologias.",
    ];
    const ranges = enemParseSubjectRanges(lines);
    expect(ranges.get(1)).toBe<SubjectId>("ciencias-humanas");
    expect(ranges.get(45)).toBe<SubjectId>("ciencias-humanas");
    expect(ranges.get(46)).toBe<SubjectId>("ciencias-natureza");
    expect(ranges.get(90)).toBe<SubjectId>("ciencias-natureza");
  });

  it("handles the 2009 day-2 variant (no trailing de, wrapped name)", () => {
    const lines = [
      "a. as questões de número 91 a 135 são relativas à área",
      "de Linguagens, Códigos e suas Tecnologias;",
      "b. as questões de número 136 a 180 são relativas à área",
      "de Matemática e suas Tecnologias.",
    ];
    const ranges = enemParseSubjectRanges(lines);
    expect(ranges.get(91)).toBe<SubjectId>("linguagens");
    expect(ranges.get(140)).toBe<SubjectId>("matematica");
    expect(ranges.get(180)).toBe<SubjectId>("matematica");
  });

  it("handles the 2024 comma phrasing", () => {
    const lines = [
      "a) questões de número 01 a 45, relativas à área de Linguagens, Códigos e suas Tecnologias;",
      "c) questões de número 46 a 90, relativas à área de Ciências Humanas e suas Tecnologias.",
    ];
    const ranges = enemParseSubjectRanges(lines);
    expect(ranges.get(5)).toBe<SubjectId>("linguagens");
    expect(ranges.get(50)).toBe<SubjectId>("ciencias-humanas");
  });
});

describe("enemTextEncodingOk", () => {
  it("accepts intact Portuguese text", () => {
    expect(enemTextEncodingOk(good).ok).toBe(true);
  });

  it("rejects the 2010 CID-cipher garbage (no accents, uppercase-heavy)", () => {
    const ciphered = "4XDO IRUPD GH REWHQomR GH HQHUJLD HQWUH DV D SUHVHQWDGDV ".repeat(60);
    expect(enemTextEncodingOk(ciphered)).toEqual({ ok: false, reason: "no-accents" });
  });

  it("rejects text-poor files", () => {
    expect(enemTextEncodingOk("Ciências 123")).toEqual({ ok: false, reason: "too-little-text" });
  });

  it("rejects the 2021 cipher font (control-char contamination)", () => {
    const contaminated = good.slice(0, 3000) + "\u0002\u0003\u0005\u0006\u0007".repeat(300);
    expect(enemTextEncodingOk(contaminated)).toEqual({
      ok: false,
      reason: "control-char-contamination",
    });
  });
});

describe("enemParseProva + enemGateAndBuild", () => {
  const prova = [
    "EXAME NACIONAL DO ENSINO MÉDIO",
    "-- 1 of 2 --",
    "LINGUAGENS, CÓDIGOS E SUAS TECNOLOGIAS E REDAÇÃO • 1º DIA • CADERNO 1 • AZUL • 2",
    "2024",
    "a) questões de número 01 a 45, relativas à área de Linguagens, Códigos e suas Tecnologias;",
    "QUESTÃO 06",
    "A reportagem apresenta duas iniciativas. Essas iniciativas",
    "A valorizam o repertório linguístico da região.",
    "B ressaltam diferenças entre os falares.",
    "C reverenciam o trabalho feito por pesquisadores.",
    "D destacam a descontração do amazonense.",
    "E preservam o orgulho do povo manauara.",
    "QUESTÃO 07",
    "Observe o mapa de biomas brasileiros. O problema ambiental",
    "indicado no mapa é a",
    "A desertificação.",
    "B poluição dos rios.",
    "C queimadas.",
    "D desmatamento.",
    "E contaminação.",
  ].join("\n");

  const keys = new Map<number, EnemGabaritoKey>([
    [6, { letter: "A" }],
    [7, { letter: "D" }],
  ]);

  it("lifts blocks, joins keys, maps subjects and emits pt-BR rows", () => {
    const parsed = enemParseProva(prova, "2024", 1, keys);
    expect(parsed.blocksSeen).toBe(2);
    expect(parsed.questions).toHaveLength(2);
    const first = parsed.questions[0];
    expect(first).toMatchObject({ number: 6, subjectId: "linguagens", correctLetter: "A" });
    expect(first?.options).toHaveLength(5);

    const built = enemGateAndBuild(first!);
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.row.language).toBe("pt-BR");
      expect(built.row.year).toBe("");
      expect(built.row.sourceDataset).toBe("br-enem");
      expect(built.row.correctAnswer).toBe("valorizam o repertório linguístico da região.");
    }
  });

  it("rejects figure-referencing questions at the gate", () => {
    const parsed = enemParseProva(prova, "2024", 1, keys);
    const figureQuestion = parsed.questions.find((q) => q.number === 7);
    const built = enemGateAndBuild(figureQuestion!);
    expect(built).toEqual({ ok: false, reason: "figure-ref" });
  });

  it("skips foreign-language questions 1–5 on 2017+ day-1 booklets", () => {
    const withFl = ["QUESTÃO 01", "The English text prompt is here.", "A one", "B two", "C three", "D four", "E five", ...prova.split("\n")].join("\n");
    const flKeys = new Map<number, EnemGabaritoKey>([[1, { letter: "B" }], [6, { letter: "A" }], [7, { letter: "D" }]]);
    const parsed = enemParseProva(withFl, "2024", 1, flKeys, { skipFl: true });
    expect(parsed.rejected["foreign-language-skipped"]).toBe(1);
    expect(parsed.questions.every((q) => q.number > 5)).toBe(true);
  });
});
