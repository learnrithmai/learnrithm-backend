/**
 * NY Regents / Grades 3–8 released-items ingester — the examBank pipeline's
 * first real-source adapter (spec: docs/EXAM_BANK_INTEGRATION_PLAN.md §3.2).
 *
 * Ingests REAL past-exam MCQs from nysedregents.org (plain static hosting)
 * into ExamBankQuestion and maintains the single ExamBankExam row (slug
 * "nysed-released"). Idempotent: rows are keyed by contentHash, so re-running
 * only tops up new files.
 *
 * Two PDF families live on the site, each with its own tolerant parser:
 *
 *   1. Grades 3–8 math "released items" — one PDF per grade/year containing
 *      the questions AND a trailing "Map to the Standards" table whose rows
 *      look like `2  Multiple Choice  D 1 NGLS… 0.84` (question → correct
 *      letter → p-value). Question numbers print at the BOTTOM of each page
 *      under the questions they belong to, so blocks are zipped to numbers
 *      per page and pages with a count mismatch are skipped wholesale.
 *
 *   2. Regents HS exams (Algebra I / Geometry / Algebra II) — exam booklet +
 *      separate scoring-key PDF whose rows look like
 *      `Algebra I  June '25  1  3  MC  2` (question → 1-based key).
 *
 * PDF text extraction is lossy, so quality gates SKIP anything that cannot
 * be confidently rendered as text (never insert a question whose answer key
 * wasn't found — hard rule):
 *   - glyph placeholders: tabs / doubled spaces where an image (equation,
 *     radical, figure) was dropped by the extractor;
 *   - figure references: "shown below", diagrams, graphs, number lines …
 *     (unanswerable without the visual);
 *   - mangled math font (HS booklets render −, +, =, ∞ as "2", "1", "5",
 *     "`") — detected via option shape + adjacency markers;
 *   - duplicate / non-unique options (e.g. all "?").
 *
 * Every accepted candidate still passes normalize.toCanonicalQuestion, and
 * each file logs its acceptance rate (accepted vs MCQs seen in the key).
 *
 * Run:  npx tsx --env-file .env.development.local src/services/examBank/ingest/regents.ts
 * (a.k.a. npm run ingest:regents). Downloads are cached under .cache/exambank/
 * (gitignored) so reruns don't re-fetch.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { PDFParse } from "pdf-parse";
import { Prisma } from "@prisma/client";
import prisma from "@/config/db/prisma";
import log from "@/utils/chalkLogger";
import { hashQuestion, toCanonicalQuestion, type CanonicalQuestion } from "../normalize";
import { ALLOWED_SOURCES, assertSourceAllowed } from "../licenseGate";

// ─── Source config ─────────────────────────────────────────────────────────

const SOURCE_ID = "nysed-regents";
const EXAM_SLUG = "nysed-released";
const LICENSE = ALLOWED_SOURCES[SOURCE_ID]; // keep the catalog row in sync with the gate
const CACHE_DIR = path.resolve(process.cwd(), ".cache", "exambank");
const DOWNLOAD_CONCURRENCY = 6;

/**
 * Grades 3–8 released-items files. Task spec asks for 2024 + 2025; the 2023
 * files live at the identical URL pattern and layout, so they're included
 * (2021/2022 URLs 404 — checked 2026-09-21).
 */
const GRADE_YEARS = ["2023", "2024", "2025"] as const;
const GRADES = [3, 4, 5, 6, 7, 8] as const;

interface GradeFile {
  subjectId: string;
  year: string;
  url: string;
  basename: string;
}

const GRADE_FILES: GradeFile[] = GRADE_YEARS.flatMap((year) =>
  GRADES.map((grade) => ({
    subjectId: `math-g${grade}`,
    year,
    url: `https://www.nysedregents.org/ei/math/${year}/${year}-released-items-math-g${grade}.pdf`,
    basename: `${year}-released-items-math-g${grade}.pdf`,
  }))
);

/**
 * Regents HS math booklets. The 3–8 PDFs carry most of their options as
 * IMAGES (fractions / number sentences), which caps text-clean yield; the HS
 * booklets typeset prose options and give the bank real Regents coverage.
 * File naming on the site is inconsistent per administration — explicit
 * entries are safer than a pattern.
 */
interface RegentsFile {
  subjectId: string;
  year: string;
  examUrl: string;
  keyUrl: string;
  basename: string;
}

const REGENTS_FILES: RegentsFile[] = [
  // Algebra I — https://www.nysedregents.org/algebraone/
  { subjectId: "math-algebra-i", year: "2024", examUrl: "https://www.nysedregents.org/algebraone/124/algone12024-exam.pdf", keyUrl: "https://www.nysedregents.org/algebraone/124/algone12024-sk.pdf", basename: "algone12024-exam.pdf" },
  { subjectId: "math-algebra-i", year: "2024", examUrl: "https://www.nysedregents.org/algebraone/624/algone62024-exam.pdf", keyUrl: "https://www.nysedregents.org/algebraone/624/algone62024-sk.pdf", basename: "algone62024-exam.pdf" },
  { subjectId: "math-algebra-i", year: "2024", examUrl: "https://www.nysedregents.org/algebraone/824/algone82024-exam.pdf", keyUrl: "https://www.nysedregents.org/algebraone/824/algone82024-sk.pdf", basename: "algone82024-exam.pdf" },
  { subjectId: "math-algebra-i", year: "2025", examUrl: "https://www.nysedregents.org/algebraone/125/algone-12025-exam.pdf", keyUrl: "https://www.nysedregents.org/algebraone/125/algone-12025-sk.pdf", basename: "algone-12025-exam.pdf" },
  { subjectId: "math-algebra-i", year: "2025", examUrl: "https://www.nysedregents.org/algebraone/625/algone-62025-exam.pdf", keyUrl: "https://www.nysedregents.org/algebraone/625/algone-62025-sk.pdf", basename: "algone-62025-exam.pdf" },
  { subjectId: "math-algebra-i", year: "2025", examUrl: "https://www.nysedregents.org/algebraone/825/algone-82025-exam.pdf", keyUrl: "https://www.nysedregents.org/algebraone/825/algone-82025-sk.pdf", basename: "algone-82025-exam.pdf" },
  { subjectId: "math-algebra-i", year: "2026", examUrl: "https://www.nysedregents.org/algebraone/126/algone-12026-exam.pdf", keyUrl: "https://www.nysedregents.org/algebraone/126/algone-12026-sk.pdf", basename: "algone-12026-exam.pdf" },
  { subjectId: "math-algebra-i", year: "2026", examUrl: "https://www.nysedregents.org/algebraone/626/algone-62026-exam.pdf", keyUrl: "https://www.nysedregents.org/algebraone/626/algone-62026-sk.pdf", basename: "algone-62026-exam.pdf" },
  { subjectId: "math-algebra-i", year: "2026", examUrl: "https://www.nysedregents.org/algebraone/826/algone-82026-exam.pdf", keyUrl: "https://www.nysedregents.org/algebraone/826/algone-82026-sk.pdf", basename: "algone-82026-exam.pdf" },
  { subjectId: "math-algebra-i", year: "2023", examUrl: "https://www.nysedregents.org/algebraone/123/algone12023-exam.pdf", keyUrl: "https://www.nysedregents.org/algebraone/123/algone12023-sk.pdf", basename: "algone12023-exam.pdf" },
  { subjectId: "math-algebra-i", year: "2023", examUrl: "https://www.nysedregents.org/algebraone/623/algone62023-exam.pdf", keyUrl: "https://www.nysedregents.org/algebraone/623/algone62023-sk.pdf", basename: "algone62023-exam.pdf" },
  { subjectId: "math-algebra-i", year: "2023", examUrl: "https://www.nysedregents.org/algebraone/823/algone82023-exam.pdf", keyUrl: "https://www.nysedregents.org/algebraone/823/algone82023-sk.pdf", basename: "algone82023-exam.pdf" },
  { subjectId: "math-algebra-i", year: "2022", examUrl: "https://www.nysedregents.org/algebraone/622/algone62022-exam.pdf", keyUrl: "https://www.nysedregents.org/algebraone/622/algone62022-sk.pdf", basename: "algone62022-exam.pdf" },
  { subjectId: "math-algebra-i", year: "2022", examUrl: "https://www.nysedregents.org/algebraone/822/algone82022-exam.pdf", keyUrl: "https://www.nysedregents.org/algebraone/822/algone82022-sk.pdf", basename: "algone82022-exam.pdf" },
  { subjectId: "math-algebra-i", year: "2021", examUrl: "https://www.nysedregents.org/algebraone/621/algone-v202-exam.pdf", keyUrl: "https://www.nysedregents.org/algebraone/621/algone-v202-sk.pdf", basename: "algone-v202-exam.pdf" },
  { subjectId: "math-algebra-i", year: "2020", examUrl: "https://www.nysedregents.org/algebraone/120/algone12020-exam.pdf", keyUrl: "https://www.nysedregents.org/algebraone/120/algone12020-sk.pdf", basename: "algone12020-exam.pdf" },
  { subjectId: "math-algebra-i", year: "2019", examUrl: "https://www.nysedregents.org/algebraone/619/algone62019-exam.pdf", keyUrl: "https://www.nysedregents.org/algebraone/619/algone62019-sk.pdf", basename: "algone62019-exam.pdf" },
  { subjectId: "math-algebra-i", year: "2019", examUrl: "https://www.nysedregents.org/algebraone/819/algone82019-exam.pdf", keyUrl: "https://www.nysedregents.org/algebraone/819/algone82019-sk.pdf", basename: "algone82019-exam.pdf" },
  // Geometry — https://www.nysedregents.org/geometryre/
  { subjectId: "math-geometry", year: "2024", examUrl: "https://www.nysedregents.org/geometryre/124/geom12024-exam.pdf", keyUrl: "https://www.nysedregents.org/geometryre/124/geom12024-sk.pdf", basename: "geom12024-exam.pdf" },
  { subjectId: "math-geometry", year: "2024", examUrl: "https://www.nysedregents.org/geometryre/624/geom62024-exam.pdf", keyUrl: "https://www.nysedregents.org/geometryre/624/geom62024-sk.pdf", basename: "geom62024-exam.pdf" },
  { subjectId: "math-geometry", year: "2024", examUrl: "https://www.nysedregents.org/geometryre/824/geom-82024-exam.pdf", keyUrl: "https://www.nysedregents.org/geometryre/824/geom82024-sk.pdf", basename: "geom-82024-exam.pdf" },
  { subjectId: "math-geometry", year: "2025", examUrl: "https://www.nysedregents.org/geometryre/125/geom-12025-exam.pdf", keyUrl: "https://www.nysedregents.org/geometryre/125/geom-12025-sk.pdf", basename: "geom-12025-exam.pdf" },
  { subjectId: "math-geometry", year: "2025", examUrl: "https://www.nysedregents.org/geometryre/625/geom-62025-exam.pdf", keyUrl: "https://www.nysedregents.org/geometryre/625/geom-62025-sk.pdf", basename: "geom-62025-exam.pdf" },
  { subjectId: "math-geometry", year: "2025", examUrl: "https://www.nysedregents.org/geometryre/825/geom-82025-exam.pdf", keyUrl: "https://www.nysedregents.org/geometryre/825/geom-82025-sk.pdf", basename: "geom-82025-exam.pdf" },
  { subjectId: "math-geometry", year: "2026", examUrl: "https://www.nysedregents.org/geometryre/126/geom-12026-exam.pdf", keyUrl: "https://www.nysedregents.org/geometryre/126/geom-12026-sk.pdf", basename: "geom-12026-exam.pdf" },
  { subjectId: "math-geometry", year: "2026", examUrl: "https://www.nysedregents.org/geometryre/626/geom-62026-exam.pdf", keyUrl: "https://www.nysedregents.org/geometryre/626/geom-62026-sk.pdf", basename: "geom-62026-exam.pdf" },
  { subjectId: "math-geometry", year: "2026", examUrl: "https://www.nysedregents.org/geometryre/826/geom-82026-exam.pdf", keyUrl: "https://www.nysedregents.org/geometryre/826/geom-82026-sk.pdf", basename: "geom-82026-exam.pdf" },
  { subjectId: "math-geometry", year: "2023", examUrl: "https://www.nysedregents.org/geometryre/123/geom12023-exam.pdf", keyUrl: "https://www.nysedregents.org/geometryre/123/geom12023-sk.pdf", basename: "geom12023-exam.pdf" },
  { subjectId: "math-geometry", year: "2023", examUrl: "https://www.nysedregents.org/geometryre/623/geom62023-exam.pdf", keyUrl: "https://www.nysedregents.org/geometryre/623/geom62023-sk.pdf", basename: "geom62023-exam.pdf" },
  { subjectId: "math-geometry", year: "2023", examUrl: "https://www.nysedregents.org/geometryre/823/geom82023-exam.pdf", keyUrl: "https://www.nysedregents.org/geometryre/823/geo82023-sk.pdf", basename: "geom82023-exam.pdf" },
  { subjectId: "math-geometry", year: "2022", examUrl: "https://www.nysedregents.org/geometryre/622/geom62022-exam.pdf", keyUrl: "https://www.nysedregents.org/geometryre/622/geom622-sk.pdf", basename: "geom62022-exam.pdf" },
  { subjectId: "math-geometry", year: "2022", examUrl: "https://www.nysedregents.org/geometryre/822/geom82022-exam.pdf", keyUrl: "https://www.nysedregents.org/geometryre/822/geom82022-sk.pdf", basename: "geom82022-exam.pdf" },
  { subjectId: "math-geometry", year: "2020", examUrl: "https://www.nysedregents.org/geometryre/120/geom12020-exam.pdf", keyUrl: "https://www.nysedregents.org/geometryre/120/geom12020-sk.pdf", basename: "geom12020-exam.pdf" },
  { subjectId: "math-geometry", year: "2019", examUrl: "https://www.nysedregents.org/geometryre/619/geom62019-exam.pdf", keyUrl: "https://www.nysedregents.org/geometryre/619/geom62019-sk.pdf", basename: "geom62019-exam.pdf" },
  { subjectId: "math-geometry", year: "2019", examUrl: "https://www.nysedregents.org/geometryre/819/geom82019-exam.pdf", keyUrl: "https://www.nysedregents.org/geometryre/819/geom82019-sk.pdf", basename: "geom82019-exam.pdf" },
  // Algebra II — https://www.nysedregents.org/algebratwo/
  { subjectId: "math-algebra-ii", year: "2024", examUrl: "https://www.nysedregents.org/algebratwo/124/algtwo12024-exam.pdf", keyUrl: "https://www.nysedregents.org/algebratwo/124/algtwo12024-sk.pdf", basename: "algtwo12024-exam.pdf" },
  { subjectId: "math-algebra-ii", year: "2024", examUrl: "https://www.nysedregents.org/algebratwo/624/algtwo62024-exam.pdf", keyUrl: "https://www.nysedregents.org/algebratwo/624/algtwo62024-sk.pdf", basename: "algtwo62024-exam.pdf" },
  { subjectId: "math-algebra-ii", year: "2024", examUrl: "https://www.nysedregents.org/algebratwo/824/algtwo82024-exam.pdf", keyUrl: "https://www.nysedregents.org/algebratwo/824/algtwo82024-sk.pdf", basename: "algtwo82024-exam.pdf" },
  { subjectId: "math-algebra-ii", year: "2025", examUrl: "https://www.nysedregents.org/algebratwo/125/algtwo-12025-exam.pdf", keyUrl: "https://www.nysedregents.org/algebratwo/125/algtwo-12025-sk.pdf", basename: "algtwo-12025-exam.pdf" },
  { subjectId: "math-algebra-ii", year: "2025", examUrl: "https://www.nysedregents.org/algebratwo/625/algtwo-62025-exam.pdf", keyUrl: "https://www.nysedregents.org/algebratwo/625/algtwo-62025-sk.pdf", basename: "algtwo-62025-exam.pdf" },
  { subjectId: "math-algebra-ii", year: "2025", examUrl: "https://www.nysedregents.org/algebratwo/825/algtwo-82025-exam.pdf", keyUrl: "https://www.nysedregents.org/algebratwo/825/algtwo-82025-sk.pdf", basename: "algtwo-82025-exam.pdf" },
  { subjectId: "math-algebra-ii", year: "2026", examUrl: "https://www.nysedregents.org/algebratwo/126/algtwo-12026-exam.pdf", keyUrl: "https://www.nysedregents.org/algebratwo/126/algtwo-12026-sk.pdf", basename: "algtwo-12026-exam.pdf" },
  { subjectId: "math-algebra-ii", year: "2026", examUrl: "https://www.nysedregents.org/algebratwo/626/algtwo-62026-exam.pdf", keyUrl: "https://www.nysedregents.org/algebratwo/626/algtwo-62026-sk.pdf", basename: "algtwo-62026-exam.pdf" },
  { subjectId: "math-algebra-ii", year: "2026", examUrl: "https://www.nysedregents.org/algebratwo/826/algtwo-82026-exam.pdf", keyUrl: "https://www.nysedregents.org/algebratwo/826/algtwo-82026-sk.pdf", basename: "algtwo-82026-exam.pdf" },
  { subjectId: "math-algebra-ii", year: "2023", examUrl: "https://www.nysedregents.org/algebratwo/123/algtwo12023-exam.pdf", keyUrl: "https://www.nysedregents.org/algebratwo/123/algtwo12023-sk.pdf", basename: "algtwo12023-exam.pdf" },
  { subjectId: "math-algebra-ii", year: "2023", examUrl: "https://www.nysedregents.org/algebratwo/623/algtwo62023-exam.pdf", keyUrl: "https://www.nysedregents.org/algebratwo/623/algtwo62023-sk.pdf", basename: "algtwo62023-exam.pdf" },
  { subjectId: "math-algebra-ii", year: "2023", examUrl: "https://www.nysedregents.org/algebratwo/823/algtwo82023-exam.pdf", keyUrl: "https://www.nysedregents.org/algebratwo/823/algtwo82023-sk.pdf", basename: "algtwo82023-exam.pdf" },
  { subjectId: "math-algebra-ii", year: "2022", examUrl: "https://www.nysedregents.org/algebratwo/622/algtwo62022-exam.pdf", keyUrl: "https://www.nysedregents.org/algebratwo/622/algtwo622-sk.pdf", basename: "algtwo62022-exam.pdf" },
  { subjectId: "math-algebra-ii", year: "2022", examUrl: "https://www.nysedregents.org/algebratwo/822/algtwo82022-exam.pdf", keyUrl: "https://www.nysedregents.org/algebratwo/822/algtwo82022-sk.pdf", basename: "algtwo82022-exam.pdf" },
  { subjectId: "math-algebra-ii", year: "2020", examUrl: "https://www.nysedregents.org/algebratwo/120/algtwo12020-exam.pdf", keyUrl: "https://www.nysedregents.org/algebratwo/120/algtwo12020-sk.pdf", basename: "algtwo12020-exam.pdf" },
  { subjectId: "math-algebra-ii", year: "2019", examUrl: "https://www.nysedregents.org/algebratwo/619/algtwo62019-exam.pdf", keyUrl: "https://www.nysedregents.org/algebratwo/619/algtwo62019-sk.pdf", basename: "algtwo62019-exam.pdf" },
  { subjectId: "math-algebra-ii", year: "2019", examUrl: "https://www.nysedregents.org/algebratwo/819/algtwo82019-exam.pdf", keyUrl: "https://www.nysedregents.org/algebratwo/819/algtwo82019-sk.pdf", basename: "algtwo82019-exam.pdf" },
];

interface SubjectLabel {
  id: string;
  name: string;
}

const SUBJECTS: SubjectLabel[] = [
  ...GRADES.map((grade) => ({ id: `math-g${grade}`, name: `Grade ${grade} Math` })),
  { id: "math-algebra-i", name: "Algebra I (Regents)" },
  { id: "math-geometry", name: "Geometry (Regents)" },
  { id: "math-algebra-ii", name: "Algebra II (Regents)" },
];

// ─── Shared types ──────────────────────────────────────────────────────────

/** A question block lifted from a PDF, before quality gates. */
interface RawCandidate {
  number: number;
  stem: string;
  options: string[];
  /** 'A'–'D' letter (grades 3–8) or 0-based index (Regents HS); -1 = no key. */
  correctOption: string | number;
  /** Released-items p-value (fraction answering correctly), when present. */
  pValue: number | null;
  /** Tab / doubled-space placeholders seen in the stem / options. */
  stemPlaceholder: boolean;
  optionsPlaceholder: boolean;
}

interface FileReport {
  file: string;
  subjectId: string;
  year: string;
  mcqSeen: number;
  blocksDetected: number;
  accepted: number;
  rejected: Record<string, number>;
}

interface QuestionRow {
  contentHash: string;
  examSlug: string;
  subjectId: string;
  year: string;
  language: string;
  question: string;
  options: string[];
  correctAnswer: string;
  difficulty: string;
  sourceDataset: string;
  sourceRef: string;
}

// ─── Quality gates ─────────────────────────────────────────────────────────

/** Visual context the extracted text cannot carry — skip, don't guess. */
const FIGURE_REF =
  /shown (below|in the)|diagram|graphed|graph below|table below|axes below|number line|scatter plot|box plots?|histogram|stem.?and.?leaf|figure [A-D]|point [A-D]|model shown|\bFigure\b|box-and-whisker|bar graph|coordinate plane|set of axes|maps? below|\b(?:parallelogram|triangles?|rectangles?|figures?|diagrams?|graphs?|tables?|grids?|charts?|plots?|curves?|polygons?|hexagons?|pentagons?|trapezoids?|circles?|prisms?|pyramids?|quadrilaterals?|angles?)\s+(?:below|above)\b/i;

/** Tab / doubled space = the extractor dropped an inline image or glyph. */
const GLYPH_PLACEHOLDER = /\t| {2,}/;

/**
 * Pre-2024 HS booklets encode −, +, = as C0 control characters. The mapping
 * was verified against known answer keys (e.g. f(x) = 4x − 5 with key 7 for
 * f(+3)). U+0005 is "≠" in some booklets and "−" in others — it is left
 * untouched so the control-char gate rejects those questions instead of
 * storing an ambiguous glyph.
 */
function restoreMathGlyphs(text: string): string {
  return text
    // eslint-disable-next-line no-control-regex -- deliberate: these PDFs encode math operators as C0 bytes
    .replace(/\u0002/g, "+")
    // eslint-disable-next-line no-control-regex
    .replace(/\u0003/g, "\u2212")
    // eslint-disable-next-line no-control-regex
    .replace(/\u0004/g, "=");
}

/**
 * Any remaining C0 control char = unrenderable glyph → skip the question.
 * (eslint-disable: matching control chars is exactly the point here.)
 */
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/;

/**
 * Regents HS math-font mangling: − → "2", + → "1", = → "5", ∞ → "`".
 * Adjacency markers that don't occur in clean prose.
 */
const HS_MANGLE = {
  backtickOrArrow: /[`→]/,
  variableExponent: /\b[a-z]\d\b/, // "x2", "b6"
  triangleGlyph: /\bn[A-Z]{2,}\b/, // "nEQA" = mangled △EQA
  digitParen: /\d\(|\)\d/, // "256,485(0.965)", "(x 2 3)2"
  digitSandwich: /\d [12] \d/, // "5 1 5" (mangled = / + between digits)
  spacedDigits: /\d \d/, // stacked/radical values ("2 5" = 2√5)
} as const;

function hasHsMangle(text: string, includeSpacedDigits: boolean): boolean {
  return (
    HS_MANGLE.backtickOrArrow.test(text) ||
    HS_MANGLE.variableExponent.test(text) ||
    HS_MANGLE.triangleGlyph.test(text) ||
    HS_MANGLE.digitParen.test(text) ||
    HS_MANGLE.digitSandwich.test(text) ||
    (includeSpacedDigits && HS_MANGLE.spacedDigits.test(text))
  );
}

/** HS options must read as prose, or as a single clean numeric token. */
function hsOptionIsClean(option: string): boolean {
  if (/[a-zA-Z]{3,}/.test(option)) return !hasHsMangle(option, false);
  const numericIsh = /^[0-9,.$%°:\s()+[\]–—-]+$/.test(option);
  return numericIsh && !hasHsMangle(option, true);
}

function difficultyFromPValue(p: number | null): "easy" | "medium" | "hard" {
  if (p === null) return "medium";
  if (p >= 0.75) return "easy";
  if (p < 0.45) return "hard";
  return "medium";
}

// ─── Parser family 1: Grades 3–8 released items ────────────────────────────

const RELEASED_NOISE = [
  /^Page \d+/,
  /^GO ON\b/,
  /^STOP\b/,
  /^Session \d+$/,
  /^Developed and published under contract/,
  /^Copyright ©/,
  /^Name:?\s*_*/,
  /^RELEASED QUESTIONS/,
  /^TIPS FOR TAKING THE TEST/,
  /^This question is worth/,
  /^Show your work\./,
  /^THE STATE EDUCATION DEPARTMENT/,
  /^THE UNIVERSITY OF THE STATE OF NEW YORK/,
];

function isReleasedNoise(line: string): boolean {
  return RELEASED_NOISE.some((re) => re.test(line));
}

function startsWithOptionLetter(line: string, letter: string): boolean {
  return new RegExp(`^${letter}(?:\\s|$)`).test(line);
}

/** Strip the leading option letter + separator, keep raw spacing. */
function stripOptionLetter(line: string, letter: string): string {
  return line.replace(new RegExp(`^${letter}\\s*`), "");
}

/** Wrapped continuation of a stem/option line (never a new block marker). */
function isWrapLine(line: string): boolean {
  if (!line || /^\d+$/.test(line) || /^[A-D](?:\s|$)/.test(line) || isReleasedNoise(line)) {
    return false;
  }
  return /^[a-z0-9([{/"'“‘]/.test(line) || /^[\d.,()]+$/.test(line);
}

interface ReleasedKeyEntry {
  letter: string;
  pValue: number | null;
}

/** "Map to the Standards" rows: `2  Multiple Choice  D 1 NGLS… 0.84`. */
export function parseReleasedAnswerKey(text: string): { key: Map<number, ReleasedKeyEntry>; mcqSeen: number } {
  const key = new Map<number, ReleasedKeyEntry>();
  let mcqSeen = 0;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\s+/g, " ").trim();
    const match = line.match(/^(\d+) Multiple Choice ([A-D]) \d+ /);
    if (!match) continue;
    mcqSeen++;
    const pValueMatch = line.match(/(\d?\.\d+)\s*$/);
    key.set(Number(match[1]), {
      letter: match[2],
      pValue: pValueMatch ? Number(pValueMatch[1]) : null,
    });
  }
  return { key, mcqSeen };
}

/**
 * Tolerant question-section parser. Per PDF page (pdf-parse emits
 * "-- n of m --" markers): detect A→B→C→D option runs, collect the trailing
 * standalone question numbers printed at the page foot, and zip them to the
 * blocks in order. A page whose numbers/blocks don't match 1:1 is skipped
 * entirely — an unmatched question number means we cannot know which block
 * owns it.
 */
export function parseReleasedItemsQuestions(
  text: string,
  key: Map<number, ReleasedKeyEntry>
): { candidates: RawCandidate[]; blocksDetected: number } {
  const candidates: RawCandidate[] = [];
  let blocksDetected = 0;
  const pages = text.split(/--\s*\d+\s+of\s+\d+\s*--/);

  for (const page of pages) {
    if (/Map to the Standards/.test(page)) continue; // answer-key table pages
    const lines = page
      .split("\n")
      .map((line) => line.replace(/\s+$/, ""))
      .filter((line) => line !== "" && !isReleasedNoise(line.trim()));

    const blocks: { stemLines: string[]; options: { text: string; placeholder: boolean }[]; end: number }[] = [];
    let stemBuffer: string[] = [];
    let i = 0;

    while (i < lines.length) {
      if (startsWithOptionLetter(lines[i], "A")) {
        // Look ahead: A (wraps) B (wraps) C (wraps) D (wraps)
        let j = i + 1;
        let runOk = true;
        for (const letter of ["B", "C", "D"]) {
          let guard = 0;
          while (j < lines.length && isWrapLine(lines[j]) && guard++ < 3) j++;
          if (j >= lines.length || !startsWithOptionLetter(lines[j], letter)) {
            runOk = false;
            break;
          }
          j++;
        }
        if (runOk) {
          const stemLines = stemBuffer;
          stemBuffer = [];
          const options: { text: string; placeholder: boolean }[] = [];
          let k = i;
          for (const letter of ["A", "B", "C", "D"]) {
            let optionText = stripOptionLetter(lines[k], letter).trim();
            let placeholder = GLYPH_PLACEHOLDER.test(stripOptionLetter(lines[k], letter));
            k++;
            let guard = 0;
            while (k < lines.length && isWrapLine(lines[k]) && guard++ < 3) {
              if (GLYPH_PLACEHOLDER.test(lines[k])) placeholder = true;
              optionText += ` ${lines[k].trim()}`;
              k++;
            }
            options.push({ text: optionText.replace(/\s+/g, " ").trim(), placeholder });
          }
          blocks.push({ stemLines, options, end: k });
          i = k;
          continue;
        }
      }
      stemBuffer.push(lines[i]);
      i++;
    }

    if (blocks.length === 0) continue;
    blocksDetected += blocks.length;

    // Trailing question numbers live AFTER the last block on the page (2023
    // files print stacked-fraction digits mid-page — only the tail counts).
    const trailing: number[] = [];
    for (let t = blocks[blocks.length - 1].end; t < lines.length; t++) {
      if (/^\d+$/.test(lines[t])) trailing.push(Number(lines[t]));
    }
    if (trailing.length !== blocks.length) continue;

    blocks.forEach((block, index) => {
      const number = trailing[index];
      const entry = key.get(number);
      candidates.push({
        number,
        stem: block.stemLines.join(" ").replace(/\s+/g, " ").trim(),
        options: block.options.map((option) => option.text),
        correctOption: entry?.letter ?? "",
        pValue: entry?.pValue ?? null,
        stemPlaceholder: block.stemLines.some((line) => GLYPH_PLACEHOLDER.test(line)),
        optionsPlaceholder: block.options.some((option) => option.placeholder || !option.text),
      });
    });
  }
  return { candidates, blocksDetected };
}

// ─── Parser family 2: Regents HS exams + scoring keys ──────────────────────

const REGENTS_NOISE = [
  /^-- \d+ of \d+ --$/,
  /^Use this space for/,
  /^computations\./,
  /^\[\s*\d+\]$/,
  /^\[OVER\]$/,
  /^Part [IV]+$/,
  /^Answer all \d+ q/,
  /^No partial/,
  /^Utilize the information/,
  /^Note that diagrams/,
  /^choose the word or expression/,
  /^Record your answers/,
  // running footer: "Algebra I – June ’25  [3]  [OVER]"
  /^[A-Za-z][\w ’]*– .*’2\d\s*(\[\d+\]\s*)*(\[OVER\])?$/,
];

function isRegentsNoise(line: string): boolean {
  return REGENTS_NOISE.some((re) => re.test(line));
}

/**
 * Scoring-key rows: `Algebra I  June '25  1  3  MC  2` → q1 ⇒ option 3.
 * Pre-2024 keys append a Weight column (`… MC  2  1`) — optional trailing digit.
 */
export function parseRegentsScoringKey(text: string): { key: Map<number, number>; mcqSeen: number } {
  const key = new Map<number, number>();
  let mcqSeen = 0;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\s+/g, " ").trim();
    // CR rows carry "-" as the key and never match; headers don't end in digits.
    const match = line.match(/^.*\s(\d+)\s+(\d+)\s+MC\s+\d+(?:\s+\d+)?$/);
    if (!match) continue;
    mcqSeen++;
    key.set(Number(match[1]), Number(match[2]));
  }
  return { key, mcqSeen };
}

/**
 * HS booklets number questions inline ("14 The sum of …"), print options as
 * "(1) … (3) … / (2) … (4) …" (two columns), and glue margin text onto
 * question starts ("computations.\t17 …"). Numbering is strictly sequential,
 * so a start is honored only when it matches the expected next number — with
 * a ±2 catch-up so one missed start doesn't cascade — which also stops
 * data-table rows like "9 51" from masquerading as question 9.
 */
export function parseRegentsExamQuestions(
  rawText: string,
  key: Map<number, number>
): { candidates: RawCandidate[]; blocksDetected: number } {
  const text = restoreMathGlyphs(rawText);
  const lines = text
    .split("\n")
    .map((line) => line.replace(/\s+$/, "").replace(/^(Use this space for|computations\.)\s*/, ""))
    .filter((line) => line !== "" && !isRegentsNoise(line.trim()));

  const maxMC = key.size > 0 ? Math.max(...key.keys()) : 0;
  const blocks: { num: number; stemLines: string[]; options: Map<number, { text: string; placeholder: boolean }> }[] = [];
  let current: (typeof blocks)[number] | null = null;
  let expected = 1;

  for (const line of lines) {
    const trimmed = line.trim();
    const startMatch = trimmed.match(/^(\d{1,2})\s+([A-Z].*)$/);
    if (startMatch) {
      const n = Number(startMatch[1]);
      const catchesUp = n > expected && n <= expected + 2;
      if ((n === expected || catchesUp) && n <= maxMC) {
        if (current) blocks.push(current);
        current = {
          num: n,
          stemLines: [startMatch[2].trim()],
          options: new Map<number, { text: string; placeholder: boolean }>(),
        };
        expected = n + 1;
        continue;
      }
    }
    if (!current) continue;

    // Option markers "(1) … (3) …" — slice text BETWEEN markers so nested
    // parentheses can't truncate prose options, and so two-column layout
    // tabs between markers don't read as dropped glyphs. Tabs left INSIDE a
    // slice ("(1) \t3\t14" stacked fractions) still flag the option.
    const markers: { n: number; start: number; end: number }[] = [];
    for (const match of trimmed.matchAll(/\((\d)\)/g)) {
      const n = Number(match[1]);
      const atOptionBoundary = match.index === 0 || /\s/.test(trimmed[match.index - 1] ?? "");
      if (n >= 1 && n <= 4 && atOptionBoundary) {
        markers.push({ n, start: match.index ?? 0, end: (match.index ?? 0) + match[0].length });
      }
    }

    if (markers.length > 0) {
      // Text before the first marker on the FIRST option line is stem tail.
      if (current.options.size === 0 && markers[0].start > 0) {
        current.stemLines.push(trimmed.slice(0, markers[0].start).trim());
      }
      for (let m = 0; m < markers.length; m++) {
        const marker = markers[m];
        const next = markers[m + 1];
        const rawSlice = next ? trimmed.slice(marker.end, next.start) : trimmed.slice(marker.end);
        current.options.set(marker.n, {
          text: rawSlice.replace(/\s+/g, " ").trim(),
          // Leading/trailing layout tabs (two-column spacing before the next
          // "(n)" marker) are fine — only tabs left INSIDE the slice mark a
          // dropped glyph ("3\t14" stacked fraction / radical).
          placeholder: GLYPH_PLACEHOLDER.test(rawSlice.trim()),
        });
      }
      continue;
    }

    if (current.options.size > 0) {
      // Wrapped option tail ("…higher than Joe’s.")
      const last = Math.max(...current.options.keys());
      const previous = current.options.get(last) ?? { text: "", placeholder: false };
      if (previous.text.length < 400) {
        current.options.set(last, {
          text: `${previous.text} ${trimmed}`.replace(/\s+/g, " ").trim(),
          placeholder: previous.placeholder || GLYPH_PLACEHOLDER.test(trimmed),
        });
      }
    } else {
      current.stemLines.push(trimmed);
    }
  }
  if (current) blocks.push(current);

  const candidates: RawCandidate[] = blocks.map((block) => ({
    number: block.num,
    stem: block.stemLines.join(" ").replace(/\s+/g, " ").trim().replace(/^\d{1,2}\s+/, ""),
    options: [1, 2, 3, 4].map((n) => block.options.get(n)?.text ?? ""),
    correctOption: key.has(block.num) ? key.get(block.num)! - 1 : -1,
    pValue: null,
    stemPlaceholder: block.stemLines.some((line) => GLYPH_PLACEHOLDER.test(line)),
    optionsPlaceholder: [1, 2, 3, 4].some(
      (n) => block.options.get(n)?.placeholder || !(block.options.get(n)?.text ?? "")
    ),
  }));
  return { candidates, blocksDetected: blocks.length };
}

// ─── Gates + row building ──────────────────────────────────────────────────

function gateAndBuild(
  candidate: RawCandidate,
  file: { subjectId: string; year: string; basename: string },
  regentsHs: boolean
): { ok: true; row: QuestionRow } | { ok: false; reason: string } {
  const reject = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

  if (candidate.correctOption === "" || candidate.correctOption === -1) {
    return reject("no-answer-key"); // hard rule: never insert without a key
  }
  if (!candidate.stem) return reject("empty-stem");
  if (candidate.stem.length > 600) return reject("stem-too-long");
  if (candidate.stemPlaceholder || candidate.optionsPlaceholder) return reject("glyph-placeholder");
  if (CONTROL_CHARS.test(candidate.stem) || candidate.options.some((option) => CONTROL_CHARS.test(option))) {
    return reject("control-chars");
  }
  if (FIGURE_REF.test(candidate.stem)) return reject("figure-ref");
  if (candidate.options.some((option) => !option)) return reject("empty-option");
  if (candidate.options.some((option) => FIGURE_REF.test(option))) return reject("figure-ref");

  if (regentsHs) {
    if (hasHsMangle(candidate.stem, false)) return reject("mangled-math");
    if (!candidate.options.every((option) => hsOptionIsClean(option))) return reject("mangled-math");
  }

  const canonical = toCanonicalQuestion({
    question: candidate.stem,
    options: candidate.options,
    correctOption: candidate.correctOption,
    difficulty: regentsHs ? "medium" : difficultyFromPValue(candidate.pValue),
  });
  if (!canonical.ok) return reject(`canonical: ${canonical.error}`);

  const question: CanonicalQuestion = canonical.value;
  return {
    ok: true,
    row: {
      contentHash: hashQuestion(question),
      examSlug: EXAM_SLUG,
      subjectId: file.subjectId,
      year: file.year,
      language: "en",
      question: question.question,
      options: question.options,
      correctAnswer: question.correctAnswer,
      difficulty: question.difficulty ?? "medium",
      sourceDataset: SOURCE_ID,
      sourceRef: `${file.basename}#q${candidate.number}`,
    },
  };
}

// ─── Download + extraction ─────────────────────────────────────────────────

async function fetchPdf(url: string): Promise<Buffer> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(url, {
        headers: { "User-Agent": "Mozilla/5.0 (learnrithm-exambank-ingest)", Accept: "application/pdf" },
        signal: AbortSignal.timeout(60_000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.length < 1024 || buffer.subarray(0, 4).toString("latin1") !== "%PDF") {
        throw new Error(
          `not a PDF (${buffer.length} bytes, starts "${buffer.subarray(0, 24).toString("latin1").replace(/\s+/g, " ")}")`
        );
      }
      return buffer;
    } catch (error) {
      lastError = error;
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, attempt * 1500));
    }
  }
  throw new Error(`${url} failed after 3 attempts: ${(lastError as Error).message}`);
}

/** Cache-first fetch — reruns must not re-download ~100 MB of PDFs. */
async function fetchPdfCached(url: string, basename: string): Promise<Buffer> {
  const cachedPath = path.join(CACHE_DIR, basename);
  try {
    const cached = await readFile(cachedPath);
    if (cached.length > 1024 && cached.subarray(0, 4).toString("latin1") === "%PDF") return cached;
  } catch {
    // not cached
  }
  const buffer = await fetchPdf(url);
  await writeFile(cachedPath, buffer);
  return buffer;
}

async function extractPdfText(buffer: Buffer): Promise<string> {
  const parser = new PDFParse({ data: buffer });
  try {
    const result = await parser.getText();
    return result.text ?? "";
  } finally {
    await parser.destroy();
  }
}

async function mapWithConcurrency<T, R>(items: T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index]);
    }
  });
  await Promise.all(runners);
  return results;
}

// ─── DB writes ─────────────────────────────────────────────────────────────

/**
 * Idempotent insert. Prisma's createMany `skipDuplicates` is NOT supported
 * on MongoDB, so existing contentHashes are pre-filtered with a findMany and
 * rows are deduped in-run — same outcome, plus exact inserted/skipped counts.
 */
async function insertQuestions(rows: QuestionRow[]): Promise<{ inserted: number; skipped: number }> {
  const unique = new Map<string, QuestionRow>();
  for (const row of rows) if (!unique.has(row.contentHash)) unique.set(row.contentHash, row);
  const fresh = [...unique.values()];

  const existing = new Set(
    fresh.length > 0
      ? (
          await prisma.examBankQuestion.findMany({
            where: { contentHash: { in: fresh.map((row) => row.contentHash) } },
            select: { contentHash: true },
          })
        ).map((row) => row.contentHash)
      : []
  );

  const toInsert = fresh.filter((row) => !existing.has(row.contentHash));
  for (let i = 0; i < toInsert.length; i += 500) {
    await prisma.examBankQuestion.createMany({ data: toInsert.slice(i, i + 500) });
  }
  return { inserted: toInsert.length, skipped: rows.length - toInsert.length };
}

/** Catalog row for the whole NYSED family; years derived from actual rows. */
async function upsertExamRow(): Promise<{ years: string[]; rowCount: number }> {
  const yearRows = await prisma.examBankQuestion.findMany({
    where: { examSlug: EXAM_SLUG },
    select: { year: true },
    distinct: ["year"],
  });
  const years = yearRows
    .map((row) => row.year)
    .filter((year): year is string => Boolean(year))
    .sort();

  const subjectsJson = SUBJECTS as unknown as Prisma.InputJsonValue;
  await prisma.examBankExam.upsert({
    where: { slug: EXAM_SLUG },
    update: { subjects: subjectsJson, years, source: SOURCE_ID, license: LICENSE, isActive: true },
    create: {
      slug: EXAM_SLUG,
      name: "NY State Released Exams (Grades 3–8 & Regents Math)",
      category: "secondary",
      region: "US",
      subjects: subjectsJson,
      years,
      source: SOURCE_ID,
      license: LICENSE,
      isActive: true,
    },
  });

  const rowCount = await prisma.examBankQuestion.count({ where: { examSlug: EXAM_SLUG } });
  return { years, rowCount };
}

// ─── Orchestration ─────────────────────────────────────────────────────────

async function processGradeFile(file: GradeFile): Promise<{ rows: QuestionRow[]; report: FileReport }> {
  const buffer = await fetchPdfCached(file.url, file.basename);
  const text = await extractPdfText(buffer);
  const { key, mcqSeen } = parseReleasedAnswerKey(text);
  const { candidates, blocksDetected } = parseReleasedItemsQuestions(text, key);

  const report: FileReport = {
    file: file.basename,
    subjectId: file.subjectId,
    year: file.year,
    mcqSeen,
    blocksDetected,
    accepted: 0,
    rejected: {},
  };
  const rows: QuestionRow[] = [];
  for (const candidate of candidates) {
    const result = gateAndBuild(candidate, file, false);
    if (result.ok) {
      rows.push(result.row);
      report.accepted++;
    } else {
      report.rejected[result.reason] = (report.rejected[result.reason] ?? 0) + 1;
    }
  }
  return { rows, report };
}

async function processRegentsFile(file: RegentsFile): Promise<{ rows: QuestionRow[]; report: FileReport }> {
  const [examBuffer, keyBuffer] = await Promise.all([
    fetchPdfCached(file.examUrl, file.basename),
    fetchPdfCached(file.keyUrl, file.basename.replace("-exam.pdf", "-sk.pdf")),
  ]);
  const [examText, keyText] = await Promise.all([extractPdfText(examBuffer), extractPdfText(keyBuffer)]);
  const { key, mcqSeen } = parseRegentsScoringKey(keyText);
  const { candidates, blocksDetected } = parseRegentsExamQuestions(examText, key);

  const report: FileReport = {
    file: file.basename,
    subjectId: file.subjectId,
    year: file.year,
    mcqSeen,
    blocksDetected,
    accepted: 0,
    rejected: {},
  };
  const rows: QuestionRow[] = [];
  for (const candidate of candidates) {
    const result = gateAndBuild(candidate, file, true);
    if (result.ok) {
      rows.push(result.row);
      report.accepted++;
    } else {
      report.rejected[result.reason] = (report.rejected[result.reason] ?? 0) + 1;
    }
  }
  return { rows, report };
}

async function main(): Promise<void> {
  log.service("ExamBank ingest", "NY Regents / Grades 3–8 released items → exam bank");
  assertSourceAllowed(SOURCE_ID); // license gate before any write
  await mkdir(CACHE_DIR, { recursive: true });
  log.info(
    "ExamBank ingest",
    `cache ${CACHE_DIR}; ${GRADE_FILES.length} grade files + ${REGENTS_FILES.length} Regents files`
  );

  const failures: { file: string; error: string }[] = [];
  const handle =
    <T extends GradeFile | RegentsFile>(process: (file: T) => Promise<{ rows: QuestionRow[]; report: FileReport }>) =>
    async (file: T): Promise<{ rows: QuestionRow[]; report: FileReport | null }> => {
      try {
        return await process(file);
      } catch (error) {
        failures.push({ file: file.basename, error: (error as Error).message });
        return { rows: [], report: null };
      }
    };

  const results = [
    ...(await mapWithConcurrency(GRADE_FILES, DOWNLOAD_CONCURRENCY, handle(processGradeFile))),
    ...(await mapWithConcurrency(REGENTS_FILES, DOWNLOAD_CONCURRENCY, handle(processRegentsFile))),
  ];
  const reports = results.map((result) => result.report).filter((report): report is FileReport => report !== null);

  // ── per-file acceptance log ──
  log.service("ExamBank ingest", "── per-file acceptance (accepted / MCQs seen) ──");
  for (const report of reports) {
    const rate = report.mcqSeen > 0 ? `${Math.round((report.accepted / report.mcqSeen) * 100)}%` : "n/a";
    const reasons = Object.entries(report.rejected)
      .sort((a, b) => b[1] - a[1])
      .map(([reason, count]) => `${reason}:${count}`)
      .join(" ");
    log.info(
      "ExamBank ingest",
      `${report.file} — ${report.accepted}/${report.mcqSeen} (${rate}) [blocks ${report.blocksDetected}] ${reasons}`
    );
  }
  for (const failure of failures) {
    log.error("ExamBank ingest", `${failure.file} FAILED — ${failure.error}`);
  }

  // ── insert ──
  const allRows = results.flatMap((result) => result.rows);
  if (allRows.length > 0) {
    const { inserted, skipped } = await insertQuestions(allRows);
    log.database(
      "ExamBank ingest",
      `questions inserted=${inserted} skipped(dup hash)=${skipped} of ${allRows.length} accepted`
    );
  } else {
    log.warn("ExamBank ingest", "no rows accepted from any file — nothing inserted");
  }

  // ── catalog row ──
  const { years, rowCount } = await upsertExamRow();
  log.success("ExamBank ingest", {
    summary: "nysed-released",
    filesProcessed: reports.length,
    filesFailed: failures.length,
    accepted: allRows.length,
    totalBankQuestions: rowCount,
    years,
  });
}

// ── CLI entry ──────────────────────────────────────────────────────────────

if (require.main === module) {
  main()
    .then(() => prisma.$disconnect())
    .catch(async (error) => {
      log.error("ExamBank ingest FAILED", error instanceof Error ? error.stack ?? error.message : error);
      await prisma.$disconnect().catch(() => undefined);
      process.exitCode = 1;
    });
}

export { GRADE_FILES, REGENTS_FILES, main as runRegentsIngest };
