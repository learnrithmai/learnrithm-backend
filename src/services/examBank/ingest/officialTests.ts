/**
 * Official free practice-test ingester — SAT / ACT / TOEFL iBT / IELTS (Academic)
 * (spec: docs/EXAM_BANK_INTEGRATION_PLAN.md §2 "official free practice" sources).
 *
 * Four exam rows, each fed exclusively from the boards' own free practice PDFs:
 *
 *   sat    (source us-sat)        College Board paper practice tests #4–#11
 *                                 (digital-adapted print forms) + the matching
 *                                 ANSWER EXPLANATIONS PDF per test — the only
 *                                 source in this file that carries per-question
 *                                 explanations, joined onto every question.
 *   act    (source us-act)        "Preparing for the ACT" booklets (2024–25 and
 *                                 2025–26 forms) + ACT Practice Tests 2–4 forms;
 *                                 answer keys parsed from each booklet's own
 *                                 "Scoring Key" tables.
 *   toefl  (source toefl-ets)     ETS full-length practice tests 1–3 — Reading
 *                                 section MCQs only (Listening/Speaking/Writing
 *                                 need audio or are free-form → out of scope).
 *   ielts  (source ielts-official) IELTS Academic Reading sample-tasks PDF —
 *                                 single-answer lettered tasks only (multiple
 *                                 choice, matching features, matching sentence
 *                                 endings, True/False/Not Given).
 *
 * Shared pipeline rules (mirrors ingest/regents.ts):
 *   - downloads cached under .cache/exambank/official/ (gitignored);
 *   - every candidate passes normalize.toCanonicalQuestion;
 *   - HARD RULE: a question whose correct answer could not be resolved from an
 *     official key/explanation is never inserted;
 *   - passage-dependent questions (SAT R&W, ACT Reading/Science, TOEFL, IELTS)
 *     get the passage prepended — inline when short, excerpted when long — so
 *     each row is self-contained;
 *   - insert is idempotent on contentHash; the catalog cache is invalidated
 *     once after all writes.
 *
 * All PDFs are lossy under text extraction, so quality gates skip anything that
 * cannot be confidently rendered: figure/table references, dropped-glyph
 * placeholders (tabs / doubled spaces), mangled math fonts, stacked fractions,
 * stem-less ACT "NO CHANGE" items (their underline lives in the passage art),
 * and multi-answer IELTS tasks ("Choose TWO letters").
 *
 * Run:  npx tsx --env-file .env.development.local src/services/examBank/ingest/officialTests.ts
 * (a.k.a. npm run ingest:official)
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { PDFParse } from "pdf-parse";
import { Prisma } from "@prisma/client";
import prisma from "@/config/db/prisma";
import log from "@/utils/chalkLogger";
import { hashQuestion, toCanonicalQuestion, type CanonicalQuestion } from "../normalize";
import { assertSourceAllowed } from "../licenseGate";
import { invalidateExamBankCache } from "../bankService";

// ─── Exam targets ───────────────────────────────────────────────────────────

type OfficialExamKey = "sat" | "act" | "toefl" | "ielts";

interface OfficialSubject {
  id: string;
  name: string;
}

interface OfficialExamConfig {
  slug: string;
  name: string;
  category: string;
  region: string;
  sourceId: string;
  subjects: OfficialSubject[];
}

/** Practice pools, not year-labeled → years: [] everywhere (API is year-optional). */
const OFFICIAL_EXAMS: Record<OfficialExamKey, OfficialExamConfig> = {
  sat: {
    slug: "sat",
    name: "SAT",
    category: "undergraduate",
    region: "US",
    sourceId: "us-sat",
    subjects: [
      { id: "math", name: "Math" },
      { id: "reading-writing", name: "Reading & Writing" },
    ],
  },
  act: {
    slug: "act",
    name: "ACT",
    category: "undergraduate",
    region: "US",
    sourceId: "us-act",
    subjects: [
      { id: "english", name: "English" },
      { id: "mathematics", name: "Mathematics" },
      { id: "reading", name: "Reading" },
      { id: "science", name: "Science" },
    ],
  },
  toefl: {
    slug: "toefl",
    name: "TOEFL iBT",
    category: "language",
    region: "global",
    sourceId: "toefl-ets",
    subjects: [{ id: "reading", name: "Reading" }],
  },
  ielts: {
    slug: "ielts",
    name: "IELTS (Academic)",
    category: "language",
    region: "global",
    sourceId: "ielts-official",
    subjects: [{ id: "reading", name: "Reading" }],
  },
};

// ─── Shared types ───────────────────────────────────────────────────────────

/** A parsed question before quality gates (correctLetter '' = no official key). */
interface OfficialQuestion {
  exam: OfficialExamKey;
  subjectId: string;
  number: string; // question number inside its section/module (key join)
  question: string;
  options: string[];
  correctLetter: string;
  explanation?: string;
  sourceRef: string;
  /** First option letter as printed (ACT prints F–J for even items). */
  firstOptionLetter?: string;
  /** SAT Math gets extra mangled-math gates (mangled f(x), stacked fractions). */
  mathMangle?: boolean;
}

interface OfficialRow {
  contentHash: string;
  examSlug: string;
  subjectId: string;
  year: string | null;
  language: string;
  question: string;
  options: string[];
  correctAnswer: string;
  explanation: string | null;
  difficulty: string;
  sourceDataset: string;
  sourceRef: string;
}

interface OfficialFileReport {
  file: string;
  exam: OfficialExamKey;
  blocksSeen: number; // MCQ-shaped blocks lifted from the PDF
  accepted: number;
  rejected: Record<string, number>;
}

interface OfficialParseResult {
  questions: OfficialQuestion[];
  blocksSeen: number;
  rejected: Record<string, number>;
}

// ─── Download + extraction (same pattern as ingest/regents.ts) ──────────────

const CACHE_DIR = path.resolve(process.cwd(), ".cache", "exambank", "official");
const DOWNLOAD_CONCURRENCY = 3; // SAT test PDFs are ~10 MB; keep memory sane

async function officialFetchPdf(urls: string[]): Promise<Buffer> {
  let lastError: unknown;
  for (const url of urls) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const response = await fetch(url, {
          headers: {
            "User-Agent": "Mozilla/5.0 (learnrithm-exambank-ingest)",
            Accept: "application/pdf,*/*",
          },
          signal: AbortSignal.timeout(120_000),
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
  }
  throw new Error(`${urls[0]} (+${urls.length - 1} fallbacks) failed: ${(lastError as Error).message}`);
}

/** Cache-first fetch — reruns must not re-download ~80 MB of PDFs. */
async function officialFetchPdfCached(urls: string[], basename: string): Promise<Buffer> {
  const cachedPath = path.join(CACHE_DIR, basename);
  try {
    const cached = await readFile(cachedPath);
    if (cached.length > 1024 && cached.subarray(0, 4).toString("latin1") === "%PDF") return cached;
  } catch {
    // not cached
  }
  const buffer = await officialFetchPdf(urls);
  await writeFile(cachedPath, buffer);
  return buffer;
}

async function officialExtractPdfText(buffer: Buffer): Promise<string> {
  const parser = new PDFParse({ data: buffer });
  try {
    const result = await parser.getText();
    return result.text ?? "";
  } finally {
    await parser.destroy();
  }
}

async function officialMapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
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

// ─── Quality gates ──────────────────────────────────────────────────────────

/** Visual context the extracted text cannot carry — skip, don't guess. */
const OFFICIAL_FIGURE_REF =
  /shown (?:below|in the|above)|[Dd]iagram|[Gg]raph(?:ed| below| shows)|scatter ?plot|dot plot|histogram|bar graph|number line|coordinate plane|set of axes|[Vv]enn|[Mm]atrices|\bmatrix\b|according to (?:the )?(?:table|figure|graph|dot plot|data)|in (?:table|figure|graph) \d|based on (?:the )?(?:table|figure|graph|data|dot plot|results of (?:studies|experiments|study))|\bTable \d\b|\bFigure \d\b|the (?:maps?|timelines?|diagrams?|drawings?|illustrations?|photographs?|models?) (?:below|above|shown)|represents the (?:\d+ )?values in data set|in the figure|pie chart|the.*\baxes\b/i;

/** Tab / doubled space INSIDE text = the extractor dropped an inline glyph. */
const OFFICIAL_GLYPH_PLACEHOLDER = /\t| {2,}/;

// eslint-disable-next-line no-control-regex -- matching control chars is the point
const OFFICIAL_CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/;

/**
 * Math-font mangling in the SAT digital print forms: f(x) prints as "f x ( )",
 * stacked fractions leave digit-space-digit runs, graph axes leak junk rows.
 */
const OFFICIAL_MATH_MANGLE = {
  mangledFn: /\bf\s+x\s*\(/,
  coordPair: /\bx\s+y\s*,?\s*\)/,
  spacedDigits: /\d\s+\d/,
  // Dropped fraction bars: "x 4 + 2 = 12" is really x/4 — ambiguous, skip.
  varOverNumber: /\b[a-z] \d [+*=(]|=\s*[a-z] \d|\d [a-z] \d/,
  radicalJunk: /_!|~x|£/,
} as const;

function officialHasMathMangle(text: string): boolean {
  return (
    OFFICIAL_MATH_MANGLE.mangledFn.test(text) ||
    OFFICIAL_MATH_MANGLE.coordPair.test(text) ||
    OFFICIAL_MATH_MANGLE.spacedDigits.test(text) ||
    OFFICIAL_MATH_MANGLE.varOverNumber.test(text) ||
    OFFICIAL_MATH_MANGLE.radicalJunk.test(text)
  );
}

/** Passage prepending — keep every stored question self-contained. */
const PASSAGE_INLINE_MAX = 1200;
const PASSAGE_EXCERPT = 400;

function officialWithContext(questionText: string, passage: string): string {
  const clean = passage.replace(/\s+/g, " ").trim();
  if (!clean) return questionText;
  if (clean.length <= PASSAGE_INLINE_MAX) return `${clean}\n\n${questionText}`;
  return `Passage (excerpt): ${clean.slice(0, PASSAGE_EXCERPT).trim()}…\n\n${questionText}`;
}

// ─── Gate + row building ────────────────────────────────────────────────────

const OFFICIAL_STEM_MAX = 2400;
const OFFICIAL_OPTION_MAX = 320;
const OFFICIAL_EXPLANATION_MAX = 1600;

function officialCleanText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function officialGateAndBuild(
  q: OfficialQuestion
): { ok: true; row: OfficialRow } | { ok: false; reason: string } {
  const reject = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

  if (!q.correctLetter) return reject("no-answer-key"); // hard rule
  if (!q.question) return reject("empty-stem");
  if (q.question.length > OFFICIAL_STEM_MAX) return reject("stem-too-long");
  if (q.options.some((option) => !option)) return reject("empty-option");
  if (q.options.some((option) => option.length > OFFICIAL_OPTION_MAX)) return reject("option-too-long");

  const glyphy = (text: string): boolean => OFFICIAL_GLYPH_PLACEHOLDER.test(text.trim());
  if (glyphy(q.question) || q.options.some(glyphy)) return reject("glyph-placeholder");
  if (OFFICIAL_CONTROL_CHARS.test(q.question) || q.options.some((o) => OFFICIAL_CONTROL_CHARS.test(o))) {
    return reject("control-chars");
  }
  if (OFFICIAL_FIGURE_REF.test(q.question)) return reject("figure-ref");
  if (q.options.some((option) => OFFICIAL_FIGURE_REF.test(option))) return reject("figure-ref");

  if (q.mathMangle) {
    if (officialHasMathMangle(q.question)) return reject("mangled-math");
    if (q.options.some((option) => officialHasMathMangle(option))) return reject("mangled-math");
  }

  const canonical = toCanonicalQuestion({
    question: q.question,
    options: q.options,
    correctOption: q.correctLetter,
    explanation: q.explanation,
    difficulty: "medium",
  });
  if (!canonical.ok) return reject(`canonical: ${canonical.error}`);

  const question: CanonicalQuestion = canonical.value;
  return {
    ok: true,
    row: {
      contentHash: hashQuestion(question),
      examSlug: OFFICIAL_EXAMS[q.exam].slug,
      subjectId: q.subjectId,
      year: null,
      language: "en",
      question: question.question,
      options: question.options,
      correctAnswer: question.correctAnswer,
      explanation: question.explanation ?? null,
      difficulty: question.difficulty ?? "medium",
      sourceDataset: OFFICIAL_EXAMS[q.exam].sourceId,
      sourceRef: q.sourceRef,
    },
  };
}

function officialRunFile(
  exam: OfficialExamKey,
  file: string,
  questions: OfficialQuestion[],
  rejectedInParse: Record<string, number>,
  resolveLetter: (q: OfficialQuestion) => string
): { rows: OfficialRow[]; report: OfficialFileReport } {
  const report: OfficialFileReport = { file, exam, blocksSeen: 0, accepted: 0, rejected: { ...rejectedInParse } };
  const rows: OfficialRow[] = [];
  for (const question of questions) {
    report.blocksSeen++;
    const built = officialGateAndBuild({ ...question, correctLetter: resolveLetter(question) });
    if (built.ok) {
      rows.push(built.row);
      report.accepted++;
    } else {
      report.rejected[built.reason] = (report.rejected[built.reason] ?? 0) + 1;
    }
  }
  return { rows, report };
}

// ─── SAT ────────────────────────────────────────────────────────────────────

const SAT_TEST_NUMBERS = [4, 5, 6, 7, 8, 9, 10, 11] as const;

function officialSatUrls(testNo: number, kind: "test" | "answers"): string {
  return `https://satsuite.collegeboard.org/media/pdf/sat-practice-test-${testNo}-${kind === "test" ? "" : "answers-"}digital.pdf`;
}

/** SAT noise lines shared by both PDF families. */
const SAT_NOISE = [
  /^-- \d+ of \d+ --$/,
  /^Unauthorized copying or reuse/,
  /CO NTI N U E/,
  /^\.{5,}$/, // dotted filler rows
  /^\d+ QUESTIONS$/,
  /^DIRECTIONS$/,
  /^GENERAL DIRECTIONS$/,
  /^REFERENCE/,
  /^NOTES\b/,
  /^The SAT®?$|^Practice$/,
  /^Test begins on the next page\./,
  /^Make time to take the practice test/,
  /^It is one of the best ways/,
  /^After you have taken the practice test/,
  /^right away at sat\.org/,
  /^This version of the SAT Practice/,
  /in nondigital ?format/,
  /Answer Explanations/,
  /^SAT PRACTICE TEST #\d+/,
  /^SAT ANSWER EXPLANATIONS/,
  /^For students taking the digital SAT/,
  /^These answer explanations are for students/,
  /College Board, SAT, and the acorn logo/,
  /^For multiple-choice questions, solve each problem/,
  /^For student-produced response questions/,
  /^Circle only one answer/,
  /^erase the circle/,
  /^If you change your mind/,
  /^You will not get credit for questions/,
  /answer circled/,
  /^Once you['’]ve written your answer/,
  /outside the circle/,
  /^For each question, answer/,
  /symbols where needed/,
  /^Student-Produced Responses?$/,
  /^Page \d+ of \d+$/,
];

function officialSatIsNoise(line: string): boolean {
  return SAT_NOISE.some((re) => re.test(line));
}

interface SatExplanationEntry {
  letter: string;
  explanation: string;
}

/**
 * Parse an ANSWER EXPLANATIONS PDF into `rw-m1-q12`-keyed entries.
 * Headers: "Reading and Writing|Math" → "Module N" → "(NN questions)" →
 * "QUESTION N" blocks whose first paragraph names the correct choice:
 * "Choice B is the best answer because …" / "Choice B is correct. …".
 * Grid-in explanations ("The correct answer is 9.") carry no letter and are
 * naturally skipped — we never ingest student-produced-response items.
 */
function officialParseSatExplanations(text: string): Map<string, SatExplanationEntry> {
  const map = new Map<string, SatExplanationEntry>();
  const lines = text.split("\n").map((line) => line.replace(/\s+$/, ""));

  let section = ""; // 'rw' | 'math'
  let module = "";
  let current: { key: string; letter: string; explanation: string[] } | null = null;

  const flush = (): void => {
    if (!current) return;
    const explanation = officialCleanText(current.explanation.join(" ")).slice(
      0,
      OFFICIAL_EXPLANATION_MAX
    );
    if (current.letter && explanation) map.set(current.key, { letter: current.letter, explanation });
    current = null;
  };

  for (const raw of lines) {
    const line = raw.trim();

    if (line === "Reading and Writing") {
      flush();
      section = "rw";
      module = "";
      continue;
    }
    if (line === "Math") {
      flush();
      section = "math";
      module = "";
      continue;
    }
    // The explanations PDF prints "Module 1" on one line.
    const moduleLine = line.match(/^Module ([12])$/);
    if (moduleLine) {
      flush();
      module = moduleLine[1] ?? "";
      continue;
    }
    if (/^\(\d+ questions?\)$/.test(line)) continue;

    const questionMatch = line.match(/^QUESTION (\d+)$/);
    if (questionMatch && section && module) {
      flush();
      current = { key: `${section}-m${module}-q${questionMatch[1]}`, letter: "", explanation: [] };
      continue;
    }

    if (!current) continue;

    // The "why" paragraph ends where the per-choice rebuttals begin.
    if (/^Choice [A-D] is (?:incorrect|not the best)/.test(line)) {
      flush();
      continue;
    }
    if (!current.letter) {
      const letterMatch = line.match(/^Choice ([A-D]) is (?:the best answer|correct)/);
      if (letterMatch) {
        current.letter = letterMatch[1];
        // Keep the verdict sentence whole — "Choice B is the best answer
        // because …" reads as a self-contained explanation.
        current.explanation.push(line);
      }
      // Anything before the verdict line is page furniture — ignored.
      continue;
    }
    if (officialSatIsNoise(line) || line === "nn") {
      flush();
      continue;
    }
    if (current.explanation.length < 40) current.explanation.push(line);
  }
  flush();
  return map;
}

const SAT_OPTION_START = /^([A-D])\)\s*/;

/** A standalone question number, optionally glued to dotted layout junk. */
const SAT_QUESTION_NUMBER = /^[.\-~_ ]*(\d{1,2})[.\-~_ ]*$/;

/**
 * Parse one SAT practice-test PDF. Pages split on "-- n of m --"; section and
 * module headers repeat on every page; question numbers restart per module, so
 * blocks are keyed `${section}-m${module}-q${number}` to join the explanations.
 * R&W passages print inside the stem above the question prompt — the prompt is
 * split off at its "Which choice …" sentence and the passage prepended.
 */
function officialParseSatTest(
  text: string,
  testNo: number,
  explanations: Map<string, SatExplanationEntry>
): OfficialParseResult {
  const questions: OfficialQuestion[] = [];
  const rejected: Record<string, number> = {};
  let blocksSeen = 0;

  const pages = text.split(/--\s*\d+\s+of\s+\d+\s*--/);
  let section = "";
  let module = "";

  for (const page of pages) {
    const lines = page
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "" && !officialSatIsNoise(line));

    // Track section/module from the repeated page headers. The test PDF prints
    // "Module" and its digit on separate lines, in either order relative to
    // the section name — collect both, then apply.
    let pendingModule = "";
    for (const line of lines) {
      if (line === "Reading and Writing") {
        section = "rw";
        module = "";
      } else if (line === "Math") {
        section = "math";
        module = "";
      } else if (line === "Module") {
        pendingModule = "pending";
      } else if (pendingModule === "pending" && /^[12]$/.test(line)) {
        pendingModule = line;
      }
    }
    if (pendingModule === "1" || pendingModule === "2") module = pendingModule;
    if (!section || !module) continue;

    // Cursor-based block lift: find A)→D) runs, scan back for the number.
    let i = 0;
    while (i < lines.length) {
      const first = lines[i] ?? "";
      if (!first.startsWith("A)")) {
        i++;
        continue;
      }
      // Look ahead: A (wraps) B (wraps) C (wraps) D (wraps)
      const slices: { letter: string; lines: string[] }[] = [
        { letter: "A", lines: [first.replace(SAT_OPTION_START, "")] },
      ];
      let j = i + 1;
      let runOk = true;
      for (const letter of ["B", "C", "D"]) {
        let guard = 0;
        while (
          j < lines.length &&
          !SAT_OPTION_START.test(lines[j] ?? "") &&
          !SAT_QUESTION_NUMBER.test(lines[j] ?? "") &&
          guard++ < 4
        ) {
          const open = slices[slices.length - 1];
          if (open) open.lines.push(lines[j] as string);
          j++;
        }
        const marker = lines[j] ?? "";
        if (!marker.startsWith(`${letter})`)) {
          runOk = false;
          break;
        }
        slices.push({ letter, lines: [marker.replace(SAT_OPTION_START, "")] });
        j++;
      }
      if (!runOk) {
        i++;
        continue;
      }

      // Scan back over the stem to the question number.
      let stemStart = i;
      let number = 0;
      for (let k = i - 1; k >= 0 && k >= i - 45; k--) {
        const numberMatch = (lines[k] ?? "").match(SAT_QUESTION_NUMBER);
        if (numberMatch) {
          number = Number(numberMatch[1]);
          stemStart = k + 1;
          break;
        }
      }

      const options = slices.map((slice) => officialCleanText(slice.lines.join(" ")));
      const stemRaw = lines
        .slice(stemStart, i)
        .join(" ")
        .replace(/^[.\-~_ ]+/, "");

      blocksSeen++;
      if (!number) {
        rejected["no-question-number"] = (rejected["no-question-number"] ?? 0) + 1;
      } else {
        const key = `${section}-m${module}-q${number}`;
        const entry = explanations.get(key);
        const math = section === "math";
        let questionText = officialCleanText(stemRaw);

        if (!math) {
          // Split passage from prompt at the "Which choice …" sentence.
          const promptAt = questionText.lastIndexOf("Which choice");
          let passage = "";
          if (promptAt > 0) {
            passage = questionText.slice(0, promptAt).trim();
            questionText = questionText.slice(promptAt).trim();
          }
          questionText = officialWithContext(questionText, passage);
        }

        questions.push({
          exam: "sat",
          subjectId: math ? "math" : "reading-writing",
          number: key,
          question: questionText,
          options,
          correctLetter: entry?.letter ?? "",
          explanation: entry?.explanation,
          sourceRef: `sat-practice-test-${testNo}#${key}`,
          mathMangle: math,
        });
      }
      i = j;
    }
  }

  return { questions, blocksSeen, rejected };
}

// ─── ACT ────────────────────────────────────────────────────────────────────

interface OfficialSourceFile {
  label: string; // e.g. 'act-preparing-2425'
  basename: string;
  urls: string[];
}

const ACT_FILES: OfficialSourceFile[] = [
  {
    label: "act-preparing",
    basename: "act-preparing.pdf",
    urls: ["https://www.act.org/content/dam/act/unsecured/documents/Preparing-for-the-ACT.pdf"],
  },
  {
    label: "act-preparing-2425",
    basename: "act-preparing-2425.pdf",
    urls: ["https://www.act.org/content/dam/act/unsecured/documents/Preparing-for-the-ACT-24-25.pdf"],
  },
  {
    label: "act-practice-test-2",
    basename: "act-practice-test-2.pdf",
    urls: ["https://www.act.org/content/dam/act/unsecured/documents/ACT-Test-Prep-ACT-Practice-Test-2-Form.pdf"],
  },
  {
    label: "act-practice-test-3",
    basename: "act-practice-test-3.pdf",
    urls: ["https://www.act.org/content/dam/act/secured/documents/ACT-Test-Prep-ACT-Practice-Test-3-Form.pdf"],
  },
  {
    label: "act-practice-test-4",
    basename: "act-practice-test-4.pdf",
    urls: ["https://www.act.org/content/dam/act/secured/documents/ACT-Test-Prep-ACT-Practice-Test-4-Form.pdf"],
  },
];

const ACT_SECTION_HEADERS: { header: RegExp; subjectId: string }[] = [
  { header: /^ENGLISH TEST$/, subjectId: "english" },
  { header: /^MATHEMATICS TEST$/, subjectId: "mathematics" },
  { header: /^READING TEST$/, subjectId: "reading" },
  { header: /^SCIENCE TEST$/, subjectId: "science" },
];

const ACT_NOISE = [
  /^GO ON TO THE NEXT PAGE/,
  /^END OF TEST/,
  /^STOP!/,
  /DO NOT RETURN TO ANY OTHER TEST/,
  /DO NOT OPEN THIS BOOKLET/,
  /^DO YOUR FIGURING HERE/,
  /^©\d{4} by ACT/,
  /Page \d+ of \d+/,
  /^-- \d+ of \d+ --$/,
  /^Question \d+ asks about the preceding passage/,
  /^ACT PO Box/,
  /^\d+ Minutes—\d+ Questions$/,
  /^Selected Response Items|Numeric Response Items/,
  /^All of the following should be assumed/,
  /^Illustrative figures are not necessarily drawn to scale/,
  /^Geometric figures lie in a plane/,
  /^\d\. (?:Illustrative figures|Geometric figures|The word |Unless otherwise)/, // numbered notes
  /^DIRECTIONS: There are several passages/,
  /^passage is accompanied by several questions/,
  /^answer document\. You may refer to the passages/,
  /^oval on your answer document/,
  /^choose the best answer to each question/,
  /^After reading a passage/,
  /^Read each passage through once/,
  /^Some questions will ask you to base your decision/,
  /^beyond the question to determine the answer/,
  /^Make sure your answer is reasonable/,
  /indicates a straight line/,
  /indicates arithmetic mean/,
  /You are permitted to use a calculator/,
  /^\d{1,3}( \d{1,3})+$/, // printed passage line-number columns ("40 45 50 …")
  /^[1-4]\s+[1-4]$/, // test-number footer pairs
  /^Form [A-Z0-9]+$/,
  /^When taken under standard/,
  /^Contents$/,
  /^EXAMINEE STATEMENTS/,
];

function officialActIsNoise(line: string): boolean {
  return ACT_NOISE.some((re) => re.test(line));
}

/** ACT option markers come in two alphabets: A–D (odd items) and F–J (even). */
function officialActOptionMarker(line: string): string | null {
  const match = line.match(/^([A-J])[.)]\s*(.*)$/);
  if (!match) return null;
  const letter = match[1] ?? "";
  if ("EIK".includes(letter)) return null; // ACT never uses E or I
  return letter;
}

/** Strip the printed test-number glue ("2 24. It takes …" → "24. It takes …"). */
function officialActStripGlue(line: string): string {
  return line.replace(/^[1-4][ \t]+(?=\d{1,3}\.[ \t])/, "");
}

/**
 * Parse the internal "Scoring Key" tables ("English Scoring Key (for Form …)")
 * into `${subjectId}:${number}` → letter rows like `1 \t C \t CSE`.
 */
function officialParseActKeys(text: string): Map<string, string> {
  const map = new Map<string, string>();
  const lines = text.split("\n");

  let subjectId = "";
  for (const raw of lines) {
    const line = raw.replace(/\s+/g, " ").trim();
    const keyHeader = line.match(/^(English|Mathematics|Reading|Science) Scoring Key/);
    if (keyHeader) {
      subjectId = (keyHeader[1] ?? "").toLowerCase();
      continue;
    }
    if (/Conversion of Raw Scores|Scoring the Practice Writing|Answer Document/.test(line)) {
      subjectId = "";
      continue;
    }
    if (!subjectId) continue;
    const row = line.match(/^(\d{1,3}) ([A-HJ])\b/);
    if (row) map.set(`${subjectId}:${row[1]}`, row[2] as string);
  }
  return map;
}

/** Passage boundaries inside ACT sections ("Passage III", all-caps task labels). */
function officialActIsPassageBoundary(line: string): boolean {
  if (/^Passage [IVXLC]+/i.test(line)) return true;
  if (/^DIRECTIONS/.test(line)) return true;
  if (line.length > 48) return false;
  return /^[A-Z][A-Z ,:&–—-]*$/.test(line) && !/[.?!,]$/.test(line) && line !== line.toLowerCase();
}

/**
 * ACT alternates option alphabets by item number (odd → A–D, even → F–J).
 * Map a key letter to the 0-based run index, verifying the printed run's
 * alphabet matches — a mismatch means the block was mis-parsed.
 */
function officialActKeyToIndexLetter(keyLetter: string, firstOptionLetter: string | undefined): string {
  if (!keyLetter) return "";
  const keyAlphabet = "FGHJ".includes(keyLetter) ? "FGHJ" : "ABCD";
  const runAlphabet = firstOptionLetter && "FGHJ".includes(firstOptionLetter) ? "FGHJ" : "ABCD";
  if (keyAlphabet !== runAlphabet) return "";
  const index = (keyAlphabet === "FGHJ" ? "FGHJ" : "ABCD").indexOf(keyLetter);
  if (index < 0) return "";
  return String.fromCharCode("A".charCodeAt(0) + index);
}

/**
 * Parse one ACT booklet/form. Questions print as "N. stem" (numbers restart per
 * section); options as "A. … B. … C. … D. …" or "F. … G. … H. … J. …". The
 * prose since the last passage boundary is prepended as context for
 * passage-based sections; stem-less "NO CHANGE" English items are rejected
 * (their underline lives in passage art we cannot recover reliably).
 */
function officialParseActTest(text: string, label: string): OfficialParseResult {
  const questions: OfficialQuestion[] = [];
  const rejected: Record<string, number> = {};
  let blocksSeen = 0;
  const bump = (reason: string): void => {
    rejected[reason] = (rejected[reason] ?? 0) + 1;
  };

  const lines = text
    .split("\n")
    .map((line) => officialActStripGlue(line.replace(/\s+$/, "")))
    // Noise checks run on a whitespace-normalized copy — printed line-number
    // columns ("40 \t45 \t50 …") and page furniture use tabs.
    .filter((line) => line.trim() !== "" && !officialActIsNoise(line.replace(/\s+/g, " ").trim()));

  // Split into the four sections.
  const sectionStarts: { subjectId: string; start: number }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const header = ACT_SECTION_HEADERS.find((candidate) => candidate.header.test(lines[i] ?? ""));
    if (header) sectionStarts.push({ subjectId: header.subjectId, start: i + 1 });
  }

  for (let s = 0; s < sectionStarts.length; s++) {
    const section = sectionStarts[s];
    if (!section) continue;
    const end = s + 1 < sectionStarts.length ? (sectionStarts[s + 1]?.start ?? lines.length) - 1 : lines.length;

    let passageBuffer: string[] = [];
    let inDirections = false; // swallow the section DIRECTIONS boilerplate
    let current: {
      number: number;
      stemLines: string[];
      options: { letter: string; text: string }[];
      context: string;
    } | null = null;

    const closeBlock = (): void => {
      if (!current) return;
      blocksSeen++;
      const stem = officialCleanText(current.stemLines.join(" "));
      const options = current.options.map((option) => officialCleanText(option.text));
      if (!stem && section.subjectId === "english") {
        bump("english-no-stem");
      } else if (section.subjectId === "english" && !stem.includes("?")) {
        // Two-column extraction interleaves passage prose with question
        // columns; a block whose "stem" is prose (no question mark) picked up
        // the wrong text — its options may belong to a neighboring item.
        bump("english-no-question");
      } else if (current.options.length !== 4 || options.some((option) => !option)) {
        bump("incomplete-options");
      } else {
        const passageBased = section.subjectId !== "mathematics";
        questions.push({
          exam: "act",
          subjectId: section.subjectId,
          number: `${section.subjectId}:${current.number}`,
          question: passageBased ? officialWithContext(stem, current.context) : stem,
          options,
          correctLetter: "",
          firstOptionLetter: current.options[0]?.letter,
          sourceRef: `${label}#${section.subjectId}-q${current.number}`,
        });
      }
      current = null;
    };

    for (let i = section.start; i < end; i++) {
      const line = (lines[i] ?? "").trim();
      const questionStart = line.match(/^(\d{1,3})\.\s*(.*)$/);
      const marker = officialActOptionMarker(line);

      if (questionStart) {
        // A new question always closes whatever is open — a partial block is
        // dropped (counted as incomplete) rather than glued onto the next.
        closeBlock();
        current = {
          number: Number(questionStart[1]),
          stemLines: [],
          options: [],
          context: passageBuffer.join(" "),
        };
        // "35. A. NO CHANGE" — the first option rides on the number line.
        const inlineMarker = officialActOptionMarker(questionStart[2] ?? "");
        if (inlineMarker) {
          const rest = (questionStart[2] ?? "").replace(/^[A-J][.)]\s*/, "");
          current.options.push({ letter: inlineMarker, text: rest });
        } else if (questionStart[2]) {
          current.stemLines.push(questionStart[2]);
        }
        continue;
      }

      if (current) {
        const alphabet = current.options.length === 0 ? null : "ABCD".includes(current.options[0]?.letter ?? "") ? "ABCD" : "FGHJ";
        const expected = alphabet
          ? (alphabet[current.options.length] ?? "")
          : marker && "ABCFGH".includes(marker)
            ? marker
            : "";
        if (marker && marker === expected) {
          current.options.push({ letter: marker, text: line.replace(/^[A-J][.)]\s*/, "") });
          if (current.options.length === 4) closeBlock();
          continue;
        }
        if (current.options.length === 0) {
          current.stemLines.push(line);
          continue;
        }
        // Wrapped tail of the last option.
        const last = current.options[current.options.length - 1];
        if (last && last.text.length < OFFICIAL_OPTION_MAX) {
          last.text = `${last.text} ${line}`;
        }
        continue;
      }

      // Between blocks: accumulate passage prose. Printed line-number columns
      // and the multi-line section DIRECTIONS never make it into the context.
      if (/^DIRECTIONS/i.test(line)) {
        inDirections = true;
        passageBuffer = [];
        continue;
      }
      if (officialActIsPassageBoundary(line)) {
        inDirections = false;
        passageBuffer = [];
        continue;
      }
      if (inDirections) continue;
      if (/^\d{1,3}(\.\d+)?%?$/.test(line)) continue; // passage line numbers
      passageBuffer.push(line);
    }
    closeBlock();
  }

  return { questions, blocksSeen, rejected };
}

// ─── TOEFL ──────────────────────────────────────────────────────────────────

const TOEFL_FILES: OfficialSourceFile[] = [1, 2, 3].map((n) => ({
  label: `toefl-practice-test-${n}`,
  basename: `toefl-practice-test-${n}.pdf`,
  urls:
    n === 3
      ? ["https://www.ets.org/pdfs/toefl/toefl-ibt-teachers-resources-practice-test-3.pdf"]
      : [`https://www.ets.org/pdfs/toefl/toefl-ibt-full-length-practice-test-${n}.pdf`],
}));

const TOEFL_NOISE = [
  /^TOEFL iBT® Practice Test \d+$/,
  /^-- \d+ of \d+ --$/,
  /^\d+$/,
  /^In an actual test, /,
  /^You can use Next and Back/,
  /you WILL NOT be able to return/,
  /^Question$/,
  /^Number Answer$/,
  /^Type of Task\s+Description$/,
];

function officialToeflIsNoise(line: string): boolean {
  return TOEFL_NOISE.some((re) => re.test(line));
}

/**
 * Parse one ETS TOEFL practice test — Reading section only. Module headers
 * ("Reading Section, Module N") restart question numbering; MCQs are the
 * letter-keyed rows of the module's "Answer Key" table (the word-keyed rows
 * belong to the fill-in-the-missing-letters task, which has no options and is
 * never lifted). Context = the email / notice / academic passage printed
 * between the previous question and this one.
 */
function officialParseToeflTest(text: string, label: string): OfficialParseResult {
  const questions: OfficialQuestion[] = [];
  const rejected: Record<string, number> = {};
  let blocksSeen = 0;

  // Restrict to the Reading section region (before Listening/Speaking/Writing).
  const readingStart = text.search(/^Reading Section$/m);
  if (readingStart < 0) return { questions, blocksSeen, rejected };
  const afterReading = text.slice(readingStart).search(/^(Listening|Speaking|Writing) Section$/m);
  const region = afterReading > 0 ? text.slice(readingStart, readingStart + afterReading) : text.slice(readingStart);

  const lines = region
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !officialToeflIsNoise(line));

  // Pass 1: the module answer keys. Practice tests 1–2 print row-wise
  // ("11 \tD"); test 3 (teachers' resources) prints the table COLUMN-WISE —
  // the A–D letter column stacks after the word-key column, followed by the
  // question-number column. Letters map to questions 11, 12, … in order (the
  // fill-in-the-missing-letters task always owns 1–10).
  const keys = new Map<string, string>(); // `m${module}:q${n}` → letter
  let module = 1;
  let inAnswerKey = false;
  let stackedLetters: string[] = [];
  let sawRowStyle = false;
  const flushStacked = (): void => {
    if (!sawRowStyle && stackedLetters.length > 0) {
      stackedLetters.forEach((letter, index) => {
        keys.set(`m${module}:q${11 + index}`, letter);
      });
    }
    stackedLetters = [];
    sawRowStyle = false;
  };
  for (const raw of lines) {
    const line = raw.replace(/\s+/g, " ").trim();
    const moduleHeader = line.match(/^Reading Section, Module (\d)/);
    if (moduleHeader) {
      flushStacked();
      module = Number(moduleHeader[1]);
      inAnswerKey = false;
      continue;
    }
    if (line === "Answer Key") {
      flushStacked();
      inAnswerKey = true;
      continue;
    }
    if (inAnswerKey) {
      const row = line.match(/^(\d{1,2}) ([A-D])$/);
      if (row) {
        sawRowStyle = true;
        keys.set(`m${module}:q${row[1]}`, row[2] as string);
        continue;
      }
      // Column-style stacked letter cells ("C", "D", "A", …).
      if (/^[A-D]$/.test(line)) stackedLetters.push(line);
    }
  }
  flushStacked();

  // Pass 2: lift MCQ blocks (number + stem + (A)–(D) run).
  module = 1;
  inAnswerKey = false;
  let contextBuffer: string[] = [];
  let current: { number: number; stemLines: string[]; options: string[] } | null = null;

  const closeBlock = (): void => {
    if (!current) return;
    blocksSeen++;
    if (current.options.length !== 4) {
      rejected["incomplete-options"] = (rejected["incomplete-options"] ?? 0) + 1;
    } else {
      const context = contextBuffer.join(" ");
      questions.push({
        exam: "toefl",
        subjectId: "reading",
        number: `m${module}:q${current.number}`,
        question: officialWithContext(officialCleanText(current.stemLines.join(" ")), context),
        options: current.options.map((option) => officialCleanText(option)),
        correctLetter: keys.get(`m${module}:q${current.number}`) ?? "",
        sourceRef: `${label}#m${module}-q${current.number}`,
      });
    }
    // NOTE: the context buffer is deliberately kept — sibling questions share
    // the same email/notice/passage. Only direction/module lines reset it.
    current = null;
  };

  for (const line of lines) {
    const moduleHeader = line.match(/^Reading Section, Module (\d)/);
    if (moduleHeader) {
      closeBlock();
      module = Number(moduleHeader[1]);
      inAnswerKey = false;
      contextBuffer = [];
      continue;
    }
    if (line === "Answer Key") {
      closeBlock();
      inAnswerKey = true;
      continue;
    }
    if (inAnswerKey) continue;

    // Task direction lines reset the context buffer.
    if (/^Read (an?|the) /.test(line) || /^Fill in the missing letters/.test(line) || /^\(Questions \d/.test(line)) {
      closeBlock();
      contextBuffer = [];
      continue;
    }

    const optionMatch = line.match(/^\(([A-D])\)\s*(.*)$/);
    if (optionMatch && current && current.options.length < 4) {
      current.options.push(optionMatch[2] ?? "");
      if (current.options.length === 4) closeBlock();
      continue;
    }

    const questionStart = line.match(/^(\d{1,2})\.\s+(.*)$/);
    if (questionStart && !current) {
      current = { number: Number(questionStart[1]), stemLines: [questionStart[2] ?? ""], options: [] };
      continue;
    }

    if (current && current.options.length === 0) {
      // Wrapped stem line.
      current.stemLines.push(line);
    } else if (current && current.options.length > 0 && current.options.length < 4) {
      // Wrapped option tail (only reachable when the (B)/(C) marker is missing
      // mid-run — rare; the block will be rejected as incomplete).
      const last = current.options[current.options.length - 1];
      if (last !== undefined) current.options[current.options.length - 1] = `${last} ${line}`;
    } else {
      contextBuffer.push(line);
    }
  }
  closeBlock();

  return { questions, blocksSeen, rejected };
}

// ─── IELTS ──────────────────────────────────────────────────────────────────

/**
 * IELTS Academic Reading sample tasks. The official S3 links were locked down
 * and the British Council edge blocks non-browser clients, so the Wayback
 * snapshot of the official S3 object is the reliable direct URL (verified
 * 2026-09-21; listed last so the live official URLs win if they reopen).
 */
const IELTS_URLS = [
  "https://s3.eu-west-2.amazonaws.com/ielts-web-static/production/Sample-tests/ielts-academic-reading-sample-tasks-2023.pdf",
  "https://takeielts.britishcouncil.org/sites/default/files/%5Bdownloads%5D/ielts-academic-reading-sample-tasks-2023.pdf",
  "http://web.archive.org/web/20250609125546/https://s3.eu-west-2.amazonaws.com/ielts-web-static/production/Sample-tests/ielts-academic-reading-sample-tasks-2023.pdf",
];

const IELTS_NOISE = [
  /^Page \d+ of \d+$/,
  /^-- \d+ of \d+ --$/,
  /^IELTS\.org$/,
  /^\[Note: /,
  /\]$/, // wrapped note/attribution closers ("… in the 1500s.]")
  /^©/,
  /^Adapted with permission/,
  /^NB\s/,
  /^Write the correct (letter|letters|number|numbers)/,
  /^Example$/,
];

function officialIeltsIsNoise(line: string): boolean {
  return IELTS_NOISE.some((re) => re.test(line));
}

type IeltsTaskType = "mcq1" | "mfeat" | "mend" | "tfng" | null;

function officialIeltsClassify(headerLines: string[]): IeltsTaskType {
  const joined = headerLines.join(" ").toLowerCase();
  if (joined.includes("multiple choice")) {
    // "more than one answer" contains the substring "one answer" — disambiguate.
    if (joined.includes("more than one")) return null;
    return joined.includes("one answer") ? "mcq1" : null;
  }
  if (joined.includes("matching features")) return "mfeat";
  if (joined.includes("matching sentence endings")) return "mend";
  if (joined.includes("identifying information")) return "tfng";
  return null;
}

/**
 * Parse the IELTS Academic Reading sample-tasks PDF. It is a collection of
 * independent task sections ("Academic Reading Sample Task – <Type>") each
 * followed by a sibling "(Answers)" section; only single-answer lettered tasks
 * are lifted ("Choose TWO letters" tasks are multi-answer → skipped).
 */
function officialParseIeltsReading(text: string): OfficialParseResult {
  const questions: OfficialQuestion[] = [];
  const rejected: Record<string, number> = {};
  let blocksSeen = 0;
  const bump = (reason: string): void => {
    rejected[reason] = (rejected[reason] ?? 0) + 1;
  };

  const segments = text.split(/(?=Academic Reading Sample Task [–-])/g);
  const tasks: { type: IeltsTaskType; isAnswers: boolean; lines: string[] }[] = [];

  for (const segment of segments) {
    const lines = segment
      .split("\n")
      .map((line) => line.replace(/\s+$/, "").trim())
      .filter((line) => line !== "" && !officialIeltsIsNoise(line));
    if (lines.length === 0) continue;
    // The table of contents repeats every header with dotted page leaders —
    // those TOC fragments would shadow the real "(Answers)" sections.
    if (lines.slice(0, 4).some((line) => /\.{6,}/.test(line))) continue;
    const isAnswers =
      /\(Answers\)/.test(lines[0] ?? "") || /\(Answers\)/.test(lines.slice(0, 3).join(" "));
    const type = officialIeltsClassify(
      lines.slice(0, 3).map((line) => line.replace(/\(Answers\)/g, ""))
    );
    tasks.push({ type, isAnswers, lines: lines.slice(1) });
  }

  const answerTasks = tasks.filter((task) => task.isAnswers);

  for (const task of tasks) {
    if (task.isAnswers || !task.type) continue;
    const answers = new Map<number, string>();
    const sibling = answerTasks.find((candidate) => candidate.type === task.type);
    if (!sibling) continue;
    for (const line of sibling.lines) {
      if (line.includes("&")) continue; // "1&2 IN EITHER ORDER" multi-answer rows
      const row = line.match(/^(\d{1,2})\s+([A-G]|TRUE|FALSE|NOT GIVEN)\b/);
      if (row) answers.set(Number(row[1]), (row[2] ?? "").trim());
    }

    // Passage = lines before the "Questions …" cue; items after it. Leading
    // type-fragment lines left over from the split header are dropped.
    const questionsIndex = task.lines.findIndex((line) => /^Questions \d/.test(line));
    if (questionsIndex < 0) continue;
    const passage = task.lines
      .slice(0, questionsIndex)
      .filter(
        (line) =>
          !/^(one answer|more than one answer|Information: True\/False\/Not Given|text|Endings|Features|words or phrases)$/i.test(
            line
          )
      )
      .join(" ");
    const body = task.lines.slice(questionsIndex + 1);

    // Instruction lines sit between the cue and the first numbered item.
    const firstItem = body.findIndex((line) => /^\d{1,2}\s/.test(line));
    if (firstItem < 0) continue;
    const instructions = body
      .slice(0, firstItem)
      .filter((line) => /^(Look at|Match|Choose|Complete|Do the following)/i.test(line))
      .join(" ");
    const items = body.slice(firstItem);

    if (task.type === "mcq1") {
      // Multiple Choice (one answer): each numbered stem owns the A–D option
      // group printed directly beneath it — parse sequentially so options can
      // never leak across questions.
      const groups: { number: number; stem: string; options: string[] }[] = [];
      let group: { number: number; stem: string; options: string[] } | null = null;
      for (const line of items) {
        const numbered = line.match(/^(\d{1,2})\s+(.*)$/);
        const lettered = numbered ? null : line.match(/^([A-D])\s+(.*)$/);
        if (numbered) {
          if (group) groups.push(group);
          group = { number: Number(numbered[1]), stem: numbered[2] ?? "", options: [] };
        } else if (group && lettered) {
          group.options.push(lettered[2] ?? "");
        }
      }
      if (group) groups.push(group);

      for (const item of groups) {
        blocksSeen++;
        const answer = answers.get(item.number) ?? "";
        const idx = answer.charCodeAt(0) - "A".charCodeAt(0);
        questions.push({
          exam: "ielts",
          subjectId: "reading",
          number: `mcq1:q${item.number}`,
          question: officialWithContext(item.stem, passage),
          options: item.options,
          correctLetter: idx >= 0 && idx < item.options.length ? answer : "",
          sourceRef: `ielts-reading-sample-tasks#mcq1-q${item.number}`,
        });
      }
    } else if (task.type === "mend" || task.type === "tfng") {
      const stems = new Map<number, string>();
      const optionLines: { letter: string; text: string }[] = [];
      for (const line of items) {
        const lettered = line.match(/^([A-G])\s+(.*)$/);
        const numbered = lettered ? null : line.match(/^(\d{1,2})\s+(.*)$/);
        if (numbered) {
          stems.set(Number(numbered[1]), numbered[2] ?? "");
        } else if (lettered) {
          optionLines.push({ letter: lettered[1] ?? "", text: lettered[2] ?? "" });
        }
      }
      const optionMap = new Map(optionLines.map((option) => [option.letter, option.text]));
      const letters = [...optionMap.keys()].sort();

      for (const [number, stemRaw] of stems) {
        blocksSeen++;
        const answer = answers.get(number);
        let options: string[] = [];
        let correctLetter = "";
        let stem = stemRaw;
        if (task.type === "tfng") {
          options = ["True", "False", "Not Given"];
          correctLetter =
            answer === "TRUE" ? "A" : answer === "FALSE" ? "B" : answer === "NOT GIVEN" ? "C" : "";
          stem = `Do the following statements agree with the information given in the passage? ${stemRaw}`;
        } else {
          options = letters.map((letter) => optionMap.get(letter) ?? "");
          const idx = letters.indexOf(answer ?? "");
          correctLetter = idx >= 0 ? String.fromCharCode("A".charCodeAt(0) + idx) : "";
          if (instructions) {
            stem = `${instructions.replace(/\.$/, "")}: ${stemRaw}`;
          }
        }
        questions.push({
          exam: "ielts",
          subjectId: "reading",
          number: `${task.type}:q${number}`,
          question: officialWithContext(stem, passage),
          options,
          correctLetter,
          sourceRef: `ielts-reading-sample-tasks#${task.type}-q${number}`,
        });
      }
    } else if (task.type === "mfeat") {
      // Numbered items, then a stacked option list: single letters, then the
      // matching count of label lines (pdf-parse flattens the two columns).
      const stems = new Map<number, string>();
      let index = 0;
      for (; index < items.length; index++) {
        const numbered = items[index]?.match(/^(\d{1,2})\s+(.*)$/);
        if (!numbered) break;
        stems.set(Number(numbered[1]), numbered[2] ?? "");
      }
      const optionLetters: string[] = [];
      // Skip the option-list caption ("First invented or used by") before the
      // stacked single-letter column.
      while (index < items.length && !/^[A-G]$/.test(items[index] ?? "")) index++;
      while (index < items.length && /^[A-G]$/.test(items[index] ?? "")) {
        optionLetters.push(items[index] as string);
        index++;
      }
      const optionTexts: string[] = [];
      while (index < items.length && optionTexts.length < optionLetters.length) {
        const line = items[index] ?? "";
        if (/^[A-G]$/.test(line)) break;
        optionTexts.push(line);
        index++;
      }
      if (optionTexts.length !== optionLetters.length) {
        bump("mfeat-option-mismatch");
        continue;
      }
      for (const [number, stemRaw] of stems) {
        blocksSeen++;
        const answer = answers.get(number) ?? "";
        const idx = optionLetters.indexOf(answer);
        questions.push({
          exam: "ielts",
          subjectId: "reading",
          number: `mfeat:q${number}`,
          question: officialWithContext(
            instructions ? `${instructions.replace(/\.$/, "")}: ${stemRaw}` : stemRaw,
            passage
          ),
          options: optionTexts,
          correctLetter: idx >= 0 ? String.fromCharCode("A".charCodeAt(0) + idx) : "",
          sourceRef: `ielts-reading-sample-tasks#mfeat-q${number}`,
        });
      }
    }
  }

  return { questions, blocksSeen, rejected };
}

// ─── DB writes ──────────────────────────────────────────────────────────────

/** Idempotent insert — MongoDB has no createMany skipDuplicates, so pre-filter. */
async function officialInsertQuestions(
  rows: OfficialRow[]
): Promise<{ inserted: number; skipped: number }> {
  const unique = new Map<string, OfficialRow>();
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

async function officialUpsertExamRow(config: OfficialExamConfig): Promise<number> {
  const subjectsJson = config.subjects as unknown as Prisma.InputJsonValue;
  await prisma.examBankExam.upsert({
    where: { slug: config.slug },
    update: {
      subjects: subjectsJson,
      years: [],
      source: config.sourceId,
      license: "official-free-practice",
      isActive: true,
    },
    create: {
      slug: config.slug,
      name: config.name,
      category: config.category,
      region: config.region,
      subjects: subjectsJson,
      years: [],
      source: config.sourceId,
      license: "official-free-practice",
      isActive: true,
    },
  });
  return prisma.examBankQuestion.count({ where: { examSlug: config.slug } });
}

// ─── Orchestration ──────────────────────────────────────────────────────────

async function officialProcessSat(): Promise<{ rows: OfficialRow[]; reports: OfficialFileReport[] }> {
  const outcomes = await officialMapWithConcurrency(
    [...SAT_TEST_NUMBERS],
    DOWNLOAD_CONCURRENCY,
    async (testNo) => {
      try {
        const testBuffer = await officialFetchPdfCached(
          [officialSatUrls(testNo, "test")],
          `sat-practice-test-${testNo}.pdf`
        );
        const answersBuffer = await officialFetchPdfCached(
          [officialSatUrls(testNo, "answers")],
          `sat-practice-test-${testNo}-answers.pdf`
        );
        const [testText, answersText] = await Promise.all([
          officialExtractPdfText(testBuffer),
          officialExtractPdfText(answersBuffer),
        ]);
        const explanations = officialParseSatExplanations(answersText);
        const parsed = officialParseSatTest(testText, testNo, explanations);
        return { testNo, explanationsSize: explanations.size, parsed };
      } catch (error) {
        log.error("ExamBank ingest", `sat-practice-test-${testNo} FAILED — ${(error as Error).message}`);
        return { testNo, explanationsSize: 0, parsed: null };
      }
    }
  );

  const rows: OfficialRow[] = [];
  const reports: OfficialFileReport[] = [];
  for (const outcome of outcomes) {
    if (!outcome) continue;
    const run = outcome.parsed
      ? officialRunFile("sat", `sat-practice-test-${outcome.testNo}.pdf`, outcome.parsed.questions, outcome.parsed.rejected, (q) => q.correctLetter)
      : {
          rows: [],
          report: {
            file: `sat-practice-test-${outcome.testNo}.pdf`,
            exam: "sat" as const,
            blocksSeen: 0,
            accepted: 0,
            rejected: { download: 1 },
          },
        };
    rows.push(...run.rows);
    reports.push(run.report);
  }
  return { rows, reports };
}

async function officialProcessAct(): Promise<{ rows: OfficialRow[]; reports: OfficialFileReport[] }> {
  const outcomes = await officialMapWithConcurrency(ACT_FILES, DOWNLOAD_CONCURRENCY, async (file) => {
    try {
      const buffer = await officialFetchPdfCached(file.urls, file.basename);
      const text = await officialExtractPdfText(buffer);
      const keys = officialParseActKeys(text);
      const parsed = officialParseActTest(text, file.label);
      return { file, keys, parsed };
    } catch (error) {
      log.error("ExamBank ingest", `${file.basename} FAILED — ${(error as Error).message}`);
      return { file, keys: new Map<string, string>(), parsed: null };
    }
  });

  const rows: OfficialRow[] = [];
  const reports: OfficialFileReport[] = [];
  for (const outcome of outcomes) {
    if (!outcome) continue;
    const run = outcome.parsed
      ? officialRunFile(
          "act",
          outcome.file.basename,
          outcome.parsed.questions,
          outcome.parsed.rejected,
          (q) => officialActKeyToIndexLetter(outcome.keys.get(q.number) ?? "", q.firstOptionLetter)
        )
      : {
          rows: [],
          report: {
            file: outcome.file.basename,
            exam: "act" as const,
            blocksSeen: 0,
            accepted: 0,
            rejected: { download: 1 },
          },
        };
    rows.push(...run.rows);
    reports.push(run.report);
  }
  return { rows, reports };
}

async function officialProcessToefl(): Promise<{ rows: OfficialRow[]; reports: OfficialFileReport[] }> {
  const rows: OfficialRow[] = [];
  const reports: OfficialFileReport[] = [];
  for (const file of TOEFL_FILES) {
    let run: { rows: OfficialRow[]; report: OfficialFileReport };
    try {
      const buffer = await officialFetchPdfCached(file.urls, file.basename);
      const text = await officialExtractPdfText(buffer);
      const parsed = officialParseToeflTest(text, file.label);
      run = officialRunFile("toefl", file.basename, parsed.questions, parsed.rejected, (q) => q.correctLetter);
    } catch (error) {
      log.error("ExamBank ingest", `${file.basename} FAILED — ${(error as Error).message}`);
      run = {
        rows: [],
        report: { file: file.basename, exam: "toefl", blocksSeen: 0, accepted: 0, rejected: { download: 1 } },
      };
    }
    rows.push(...run.rows);
    reports.push(run.report);
  }
  return { rows, reports };
}

async function officialProcessIelts(): Promise<{ rows: OfficialRow[]; reports: OfficialFileReport[] }> {
  const rows: OfficialRow[] = [];
  const reports: OfficialFileReport[] = [];
  let run: { rows: OfficialRow[]; report: OfficialFileReport };
  try {
    const buffer = await officialFetchPdfCached(IELTS_URLS, "ielts-academic-reading-sample-tasks.pdf");
    const text = await officialExtractPdfText(buffer);
    const parsed = officialParseIeltsReading(text);
    run = officialRunFile("ielts", "ielts-academic-reading-sample-tasks.pdf", parsed.questions, parsed.rejected, (q) => q.correctLetter);
  } catch (error) {
    log.error("ExamBank ingest", `ielts-academic-reading-sample-tasks.pdf FAILED — ${(error as Error).message}`);
    run = {
      rows: [],
      report: {
        file: "ielts-academic-reading-sample-tasks.pdf",
        exam: "ielts",
        blocksSeen: 0,
        accepted: 0,
        rejected: { download: 1 },
      },
    };
  }
  rows.push(...run.rows);
  reports.push(run.report);
  return { rows, reports };
}

async function main(): Promise<void> {
  log.service("ExamBank ingest", "official practice tests (SAT / ACT / TOEFL / IELTS) → exam bank");
  for (const config of Object.values(OFFICIAL_EXAMS)) {
    assertSourceAllowed(config.sourceId); // license gate before any write
  }
  await mkdir(CACHE_DIR, { recursive: true });

  // ── parse everything ──
  const [sat, act, toefl, ielts] = await Promise.all([
    officialProcessSat(),
    officialProcessAct(),
    officialProcessToefl(),
    officialProcessIelts(),
  ]);

  const perExam: Record<OfficialExamKey, { rows: OfficialRow[]; reports: OfficialFileReport[] }> = {
    sat: { rows: sat.rows, reports: sat.reports },
    act: { rows: act.rows, reports: act.reports },
    toefl: { rows: toefl.rows, reports: toefl.reports },
    ielts: { rows: ielts.rows, reports: ielts.reports },
  };

  // ── per-file acceptance log ──
  log.service("ExamBank ingest", "── per-file acceptance (accepted / MCQ blocks seen) ──");
  for (const key of Object.keys(perExam) as OfficialExamKey[]) {
    for (const report of perExam[key]?.reports ?? []) {
      const rate =
        report.blocksSeen > 0 ? `${Math.round((report.accepted / report.blocksSeen) * 100)}%` : "n/a";
      const reasons = Object.entries(report.rejected)
        .sort((a, b) => b[1] - a[1])
        .map(([reason, count]) => `${reason}:${count}`)
        .join(" ");
      log.info(
        "ExamBank ingest",
        `[${key}] ${report.file} — ${report.accepted}/${report.blocksSeen} (${rate}) ${reasons}`
      );
    }
  }

  // ── insert + catalog rows ──
  const summary: Record<string, unknown> = {};
  let totalInserted = 0;
  for (const key of Object.keys(perExam) as OfficialExamKey[]) {
    const config = OFFICIAL_EXAMS[key];
    const rows = perExam[key]?.rows ?? [];
    let inserted = 0;
    let skipped = 0;
    if (rows.length > 0) {
      const result = await officialInsertQuestions(rows);
      inserted = result.inserted;
      skipped = result.skipped;
    }
    const withExplanation = rows.filter((row) => row.explanation).length;
    const bankTotal = await officialUpsertExamRow(config);
    const subjectCounts = await prisma.examBankQuestion.groupBy({
      by: ["subjectId"],
      where: { examSlug: config.slug },
      _count: { _all: true },
    });
    totalInserted += inserted;
    summary[key] = {
      accepted: rows.length,
      inserted,
      skippedDuplicates: skipped,
      withExplanation,
      explanationRate: rows.length > 0 ? `${Math.round((withExplanation / rows.length) * 100)}%` : "n/a",
      bankTotal,
      subjects: Object.fromEntries(subjectCounts.map((s) => [s.subjectId ?? "—", s._count._all])),
    };
  }

  // ALL writes done → drop the 5-minute catalog count cache (bankService).
  invalidateExamBankCache();

  log.success("ExamBank ingest", { summary: "official-practice-tests", inserted: totalInserted, exams: summary });
}

// ── CLI entry ───────────────────────────────────────────────────────────────

if (require.main === module) {
  main()
    .then(() => prisma.$disconnect())
    .catch(async (error) => {
      log.error("ExamBank ingest FAILED", error instanceof Error ? error.stack ?? error.message : error);
      await prisma.$disconnect().catch(() => undefined);
      process.exitCode = 1;
    });
}

export {
  ACT_FILES,
  IELTS_URLS,
  OFFICIAL_EXAMS,
  SAT_TEST_NUMBERS,
  TOEFL_FILES,
  main as runOfficialTestsIngest,
  officialActKeyToIndexLetter,
  officialGateAndBuild,
  officialParseActKeys,
  officialParseActTest,
  officialParseIeltsReading,
  officialParseSatExplanations,
  officialParseSatTest,
  officialParseToeflTest,
};
