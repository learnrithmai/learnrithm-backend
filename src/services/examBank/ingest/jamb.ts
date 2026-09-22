/**
 * JAMB UTME past-questions ingester — Nigerian undergraduate entrance exam
 * (spec: docs/EXAM_BANK_INTEGRATION_PLAN.md; license gate source "ng-jamb",
 * Peter-approved 2026-09-21 as "ng-circulated").
 *
 * Free sources actually used (researched 2026-09-21; keyed sources only —
 * the ingest hard rule is NEVER to insert a question whose answer key was
 * not found):
 *
 *   1. jambite.com (PRIMARY, structured JSON — no PDF parsing):
 *      - GET /api/free-past-question/jamb/{year}      → paper list per year
 *      - GET apps.axumtechnologies.com/jambweb/question/listPublic?id={paperId}
 *        → full question objects: question, optionA–E, answer ("Option D"),
 *          comprehension passage, image flags. Years 2013–2018, 10 subjects,
 *          ~2.5k questions. Explanations exist but sit behind jambite's paid
 *          explanation subscription (401) → not ingested.
 *
 *   2. myschoolgist.com keyed PDFs (Biology / Economics / Literature,
 *      UTME 2010–2018) and awajis.com keyed papers (Principles of Accounts
 *      2001–2005, CRK 2001–2012 with scripture references as explanations)
 *      — parsed via ingest/jambPdf.ts.
 *
 * Sources checked and SKIPPED: the ubiquitous "1983–2004" question archives
 * (awajis science/English PDFs, myschoolgist Chemistry/Maths/Government/CRK
 * question PDFs, LASU-Info/360trendic mirrors) carry no answer keys; the
 * myschoolgist Government "And-Answers" PDF is questions-only despite its
 * name; jambite 2019+ years return empty lists.
 *
 * Year policy: jambite + per-year PDF sections carry a real year → year set.
 * Cross-source repeats (myschoolgist 2013–2018 overlaps jambite) are handled
 * by contentHash dedup — same question, shuffled options included.
 *
 * Run:  npx tsx --env-file .env.development.local src/services/examBank/ingest/jamb.ts
 * (a.k.a. npm run ingest:jamb). HTTP responses are cached under
 * .cache/exambank/ (gitignored) so reruns don't re-fetch.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { Prisma } from "@prisma/client";
import prisma from "@/config/db/prisma";
import log from "@/utils/chalkLogger";
import { hashQuestion, toCanonicalQuestion, type CanonicalQuestion } from "../normalize";
import { ALLOWED_SOURCES, assertSourceAllowed } from "../licenseGate";
import { invalidateExamBankCache } from "../bankService";
import {
  CACHE_DIR,
  detectUnheadedKeyRuns,
  extractPdfText,
  fetchPdfCached,
  hasExoticGlyphs,
  parseKeyBlock,
  parseQuestionBlocks,
  splitSections,
  type KeyBlockConfig,
  type SectionSplitConfig,
} from "./jambPdf";

// ─── Source config ─────────────────────────────────────────────────────────

const SOURCE_ID = "ng-jamb";
const EXAM_SLUG = "jamb-utme";
const LICENSE = ALLOWED_SOURCES[SOURCE_ID]; // keep the catalog row in sync with the gate

const JAMBITE_SITE = "https://www.jambite.com";
const JAMBITE_API = "https://apps.axumtechnologies.com/jambweb";
const JAMBITE_YEARS = ["2013", "2014", "2015", "2016", "2017", "2018"] as const;
const JAMBITE_DELAY_MS = 700; // plain study platform — scrape politely
const JAMBITE_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
  Accept: "application/json",
  Origin: JAMBITE_SITE,
  Referer: `${JAMBITE_SITE}/`,
};

interface SubjectLabel {
  id: string;
  name: string;
}

/** Canonical subject catalog for examSlug "jamb-utme". */
const SUBJECTS: SubjectLabel[] = [
  { id: "use-of-english", name: "Use of English" },
  { id: "mathematics", name: "Mathematics" },
  { id: "physics", name: "Physics" },
  { id: "chemistry", name: "Chemistry" },
  { id: "biology", name: "Biology" },
  { id: "economics", name: "Economics" },
  { id: "government", name: "Government" },
  { id: "crk", name: "Christian Religious Knowledge" },
  { id: "literature-in-english", name: "Literature-in-English" },
  { id: "principles-of-accounts", name: "Principles of Accounts" },
];

/** jambite subjectName → canonical subjectId (lower-cased lookup). */
const JAMBITE_SUBJECT_MAP: Record<string, string> = {
  "use of english": "use-of-english",
  mathematics: "mathematics",
  physics: "physics",
  chemistry: "chemistry",
  biology: "biology",
  economics: "economics",
  government: "government",
  "christian religious knowledge": "crk",
  "christian religious studies": "crk",
  "literature-in-english": "literature-in-english",
  "principles of account": "principles-of-accounts",
  "principles of accounts": "principles-of-accounts",
};

// ─── PDF sources (myschoolgist + awajis keyed files) ───────────────────────

type PdfFamily = "myschoolgist" | "awajis";

interface PdfSource {
  family: PdfFamily;
  subjectId: string;
  url: string;
  file: string;
  /** Extra request headers (myschoolgist 403s non-browser UAs). */
  headers?: Record<string, string>;
}

const MSG_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
  Referer: "https://myschoolgist.com/news/jamb-past-questions-and-answers-biology/",
};

const PDF_SOURCES: PdfSource[] = [
  {
    family: "myschoolgist",
    subjectId: "biology",
    url: "https://myschoolgist.com/wp-content/uploads/2024/11/JAMB-Biology-Past-Questions-and-Answers.pdf",
    file: "jamb-msg-biology.pdf",
    headers: MSG_HEADERS,
  },
  {
    family: "myschoolgist",
    subjectId: "economics",
    url: "https://myschoolgist.com/wp-content/uploads/2024/11/JAMB-Economics-Past-Questions-and-Answers.pdf",
    file: "jamb-msg-economics.pdf",
    headers: MSG_HEADERS,
  },
  {
    family: "myschoolgist",
    subjectId: "literature-in-english",
    url: "https://myschoolgist.com/wp-content/uploads/2024/11/Literature-In-English-JAMB-Past-Questions-and-Answers.pdf",
    file: "jamb-msg-literature.pdf",
    headers: MSG_HEADERS,
  },
  {
    family: "awajis",
    subjectId: "principles-of-accounts",
    url: "https://awajis.com/wp-content/uploads/2015/09/jamb-past-question-ACCOUNTING-1.pdf",
    file: "jamb-awajis-accounts.pdf",
  },
  {
    family: "awajis",
    subjectId: "crk",
    url: "https://awajis.com/wp-content/uploads/2015/09/jamb-past-question-CRK-1.pdf",
    file: "jamb-awajis-crk.pdf",
  },
];

const MSG_SPLIT: SectionSplitConfig = {
  sectionHeader: /^UTME\s+(20\d\d)\s+[A-Z-]+\s+QUESTIONS/i,
  // "ANSWER KEYS" / "ANSWERS KEY:" / "ANSWER KEYS 50. B" (header line that
  // already carries pairs) — but NOT mid-question lines like "answer the
  // questions 19 and 20.".
  keyHeader: /^(?:answer\s*keys?|answers?\s*key|answers?)\s*(?::|\d|$)/i,
};

const AWAJIS_ACCOUNTS_SPLIT: SectionSplitConfig = {
  sectionHeader: /^(20\d\d)\s+UTME\s+(?:accounts|principles\s+of\s+accounts)/i,
  keyHeader: /answers?\s*$/i,
};

const AWAJIS_CRK_SPLIT: SectionSplitConfig = {
  // "UME 2001 Type R" / "UME CRS 2005" / "UTME 2012 - Type Yellow" /
  // "UTME 2013 CHRISTIAN…" (answer headers are consumed by keyHeader first).
  sectionHeader: /^(?:UTME|UME)\s+(?:CRS\s+)?(20\d\d)\b/i,
  keyHeader: /answers\s*$/i,
};

const MSG_KEY: KeyBlockConfig = {
  keyHeader: MSG_SPLIT.keyHeader,
  pairMode: "letter",
  bareLetters: true,
};

const AWAJIS_KEY: KeyBlockConfig = {
  keyHeader: /answers?\s*$/i,
  pairMode: "option",
  bareLetters: false,
};

function splitConfigFor(source: PdfSource): SectionSplitConfig {
  if (source.family === "myschoolgist") return MSG_SPLIT;
  return source.subjectId === "crk" ? AWAJIS_CRK_SPLIT : AWAJIS_ACCOUNTS_SPLIT;
}

// ─── Shared types + quality gates ──────────────────────────────────────────

interface QuestionRow {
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

interface SourceReport {
  source: string;
  papersSeen: number;
  questionsSeen: number;
  accepted: number;
  rejected: Record<string, number>;
}

function bump(rejected: Record<string, number>, reason: string): void {
  rejected[reason] = (rejected[reason] ?? 0) + 1;
}

/** Visual context the extracted text cannot carry — skip, don't guess. */
const FIGURE_REF_NG =
  /\b(diagram|diagrams|figure|fig\.?\s*\d|graphs?|chart|labelled|labeled|shown (?:below|above)|drawn (?:below|above)|sketch|map (?:below|above))\b/i;

/** Administrative CBT filler present once per paper. */
const ADMIN_PAPER_TYPE = /paper\s+type/i;

/** C0 control chars = unrenderable glyphs. */
// eslint-disable-next-line no-control-regex -- matching control chars is the point
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/;

interface GateInput {
  stem: string;
  options: string[];
  /** 'A'–'E' letter, or null when no key was recovered. */
  answerLetter: string | null;
  explanation?: string;
  year: string | null;
  subjectId: string;
  sourceRef: string;
  maxStemLength: number;
}

function gateAndBuild(input: GateInput, report: SourceReport): QuestionRow | null {
  if (input.answerLetter === null) {
    bump(report.rejected, "no-answer-key");
    return null;
  }
  if (ADMIN_PAPER_TYPE.test(input.stem)) {
    bump(report.rejected, "admin-paper-type");
    return null;
  }
  if (!input.stem) {
    bump(report.rejected, "empty-stem");
    return null;
  }
  if (input.stem.length > input.maxStemLength) {
    bump(report.rejected, "stem-too-long");
    return null;
  }
  if (CONTROL_CHARS.test(input.stem) || input.options.some((option) => CONTROL_CHARS.test(option))) {
    bump(report.rejected, "control-chars");
    return null;
  }
  if (hasExoticGlyphs(input.stem) || input.options.some((option) => hasExoticGlyphs(option))) {
    bump(report.rejected, "glyph-garbage");
    return null;
  }
  if (FIGURE_REF_NG.test(input.stem)) {
    bump(report.rejected, "figure-ref");
    return null;
  }
  if (input.options.some((option) => FIGURE_REF_NG.test(option) || !option)) {
    bump(report.rejected, "figure-ref-option");
    return null;
  }

  const canonical = toCanonicalQuestion({
    question: input.stem,
    options: input.options,
    correctOption: input.answerLetter,
    explanation: input.explanation,
    difficulty: "medium",
  });
  if (!canonical.ok) {
    bump(report.rejected, `canonical: ${canonical.error}`);
    return null;
  }

  const question: CanonicalQuestion = canonical.value;
  report.accepted++;
  return {
    contentHash: hashQuestion(question),
    examSlug: EXAM_SLUG,
    subjectId: input.subjectId,
    year: input.year,
    language: "en",
    question: question.question,
    options: question.options,
    correctAnswer: question.correctAnswer,
    explanation: question.explanation ?? null,
    difficulty: question.difficulty ?? "medium",
    sourceDataset: SOURCE_ID,
    sourceRef: input.sourceRef,
  };
}

// ─── Source 1: jambite JSON API ────────────────────────────────────────────

interface JambiteExam {
  id: number;
  subjectName: string;
  year: string;
  totalQuestions: number;
}

interface JambiteQuestion {
  id: number;
  question: string;
  imagePath: string | null;
  imageSvg: string;
  optionA: string;
  optionB: string;
  optionC: string;
  optionD: string;
  optionE: string;
  ahasImage: boolean;
  bhasImage: boolean;
  chasImage: boolean;
  dhasImage: boolean;
  ehasImage: boolean;
  answer: string;
  comprehension: string | null;
}

async function fetchJsonCached(url: string, basename: string, headers: Record<string, string>): Promise<unknown> {
  const cachedPath = path.join(CACHE_DIR, basename);
  try {
    return JSON.parse(await readFile(cachedPath, "utf8")) as unknown;
  } catch {
    // not cached
  }
  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(45_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const text = await response.text();
      const parsed = JSON.parse(text) as unknown;
      await writeFile(cachedPath, text);
      return parsed;
    } catch (error) {
      lastError = error;
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
    }
  }
  throw new Error(`${url} failed after 3 attempts: ${(lastError as Error).message}`);
}

async function ingestJambite(): Promise<{ rows: QuestionRow[]; report: SourceReport }> {
  const report: SourceReport = { source: "jambite", papersSeen: 0, questionsSeen: 0, accepted: 0, rejected: {} };
  const rows: QuestionRow[] = [];

  for (const year of JAMBITE_YEARS) {
    const yearPayload = (await fetchJsonCached(
      `${JAMBITE_SITE}/api/free-past-question/jamb/${year}`,
      `jambite-year-${year}.json`,
      JAMBITE_HEADERS
    )) as { exams?: JambiteExam[] };
    const exams = yearPayload.exams ?? [];

    for (const exam of exams) {
      const subjectId = JAMBITE_SUBJECT_MAP[exam.subjectName.toLowerCase()];
      if (!subjectId) {
        bump(report.rejected, `unmapped-subject:${exam.subjectName}`);
        continue;
      }
      report.papersSeen++;

      const paperPayload = (await fetchJsonCached(
        `${JAMBITE_API}/question/listPublic?id=${exam.id}`,
        `jambite-paper-${exam.id}.json`,
        JAMBITE_HEADERS
      )) as JambiteQuestion[];
      if (!Array.isArray(paperPayload)) {
        bump(report.rejected, "paper-not-array");
        continue;
      }

      for (const question of paperPayload) {
        report.questionsSeen++;
        const hasImage =
          Boolean(question.imagePath) ||
          Boolean(question.imageSvg) ||
          question.ahasImage ||
          question.bhasImage ||
          question.chasImage ||
          question.dhasImage ||
          question.ehasImage;
        if (hasImage) {
          bump(report.rejected, "image-question");
          continue;
        }

        const answerMatch = String(question.answer ?? "").match(/^Option\s+([A-E])$/i);
        if (!answerMatch) {
          bump(report.rejected, "unparsed-answer");
          continue;
        }

        const options = [question.optionA, question.optionB, question.optionC, question.optionD];
        if (question.optionE && question.optionE.trim()) options.push(question.optionE);

        // Fold the shared comprehension passage into the stem so each
        // question is self-contained (passage is carried per-question).
        let stem = String(question.question ?? "");
        const passage = question.comprehension?.replace(/\s+/g, " ").trim();
        if (passage) stem = `${passage}\n\n${stem}`;

        const row = gateAndBuild(
          {
            stem,
            options,
            answerLetter: answerMatch[1].toUpperCase(),
            year,
            subjectId,
            sourceRef: `jambite/${exam.id}#q${question.id}`,
            // Use-of-English passages run long; plain questions stay short.
            maxStemLength: 4000,
          },
          report
        );
        if (row) rows.push(row);
      }

      log.info(
        "ExamBank ingest",
        `jambite ${exam.subjectName} ${year} (paper ${exam.id}): ${paperPayload.length} questions → running accepted ${report.accepted}`
      );
      await new Promise((resolve) => setTimeout(resolve, JAMBITE_DELAY_MS));
    }
  }
  return { rows, report };
}

// ─── Source 2: keyed PDFs (myschoolgist + awajis) ──────────────────────────

function processPdfSection(
  family: PdfFamily,
  file: string,
  subjectId: string,
  section: { year: string; questionLines: string[]; keyLines: string[] },
  report: SourceReport
): { rows: QuestionRow[]; blocksDetected: number; blocksParsed: number; keySize: number } {
  const keyConfig = family === "myschoolgist" ? MSG_KEY : AWAJIS_KEY;
  const key = parseKeyBlock(section.keyLines, keyConfig);
  if (key.size === 0 && family === "awajis") {
    // awajis 2001 Accounts: key list has no header — recover by run detection.
    for (const [number, entry] of detectUnheadedKeyRuns(section.questionLines)) key.set(number, entry);
  }
  const { blocks, blocksDetected } = parseQuestionBlocks(section.questionLines);

  const rows: QuestionRow[] = [];
  for (const block of blocks) {
    const entry = key.get(block.number);
    // Drop cover-page artifacts that ride along on the first stem
    // ("Questions …", "TYPE U …").
    const stem = block.stem.replace(/^(?:Questions?|TYPE\s+[A-Z])\s+/i, "");
    const row = gateAndBuild(
      {
        stem,
        options: block.options,
        answerLetter: entry?.letter ?? null,
        explanation: entry?.explanation,
        year: section.year,
        subjectId,
        sourceRef: `${file}#${section.year}q${block.number}`,
        maxStemLength: 1200,
      },
      report
    );
    if (row) rows.push(row);
  }
  if (key.size === 0) bump(report.rejected, "section-without-key");
  return { rows, blocksDetected, blocksParsed: blocks.length, keySize: key.size };
}

async function ingestPdfSource(source: PdfSource): Promise<{ rows: QuestionRow[]; report: SourceReport }> {
  const report: SourceReport = {
    source: `${source.family}:${source.file}`,
    papersSeen: 0,
    questionsSeen: 0,
    accepted: 0,
    rejected: {},
  };
  const buffer = await fetchPdfCached(source.url, source.file, source.headers);
  const text = await extractPdfText(buffer);
  const lines = text.split("\n");
  const sections = splitSections(lines, splitConfigFor(source));

  const rows: QuestionRow[] = [];
  for (const section of sections) {
    report.papersSeen++;
    const { rows: sectionRows, blocksDetected, blocksParsed, keySize } = processPdfSection(
      source.family,
      source.file,
      source.subjectId,
      section,
      report
    );
    report.questionsSeen += blocksParsed;
    rows.push(...sectionRows);
    log.info(
      "ExamBank ingest",
      `${source.file} ${section.year}: ${sectionRows.length}/${blocksParsed} MCQs accepted (${blocksDetected} starts seen, key entries ${keySize})`
    );
  }
  return { rows, report };
}

// ─── DB writes ─────────────────────────────────────────────────────────────

/**
 * Idempotent insert. MongoDB does not support createMany skipDuplicates, so
 * existing contentHashes are pre-filtered (same approach as the Regents/HF
 * ingesters), giving exact inserted/skipped counts.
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

/** Catalog row for JAMB UTME; years derived from the rows actually in the DB. */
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
      name: "JAMB UTME",
      category: "undergraduate",
      region: "NG",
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

async function main(): Promise<void> {
  log.service("ExamBank ingest", "JAMB UTME past questions → exam bank (ng-jamb / ng-circulated)");
  assertSourceAllowed(SOURCE_ID); // license gate before any write
  await mkdir(CACHE_DIR, { recursive: true });

  const failures: { source: string; error: string }[] = [];
  const allRows: QuestionRow[] = [];
  const reports: SourceReport[] = [];

  try {
    const jambite = await ingestJambite();
    allRows.push(...jambite.rows);
    reports.push(jambite.report);
  } catch (error) {
    failures.push({ source: "jambite", error: (error as Error).message });
    log.error("ExamBank ingest", `jambite FAILED — ${(error as Error).message}`);
  }

  for (const source of PDF_SOURCES) {
    try {
      const result = await ingestPdfSource(source);
      allRows.push(...result.rows);
      reports.push(result.report);
    } catch (error) {
      failures.push({ source: source.file, error: (error as Error).message });
      log.error("ExamBank ingest", `${source.file} FAILED — ${(error as Error).message}`);
    }
  }

  // ── per-source acceptance log ──
  for (const report of reports) {
    const reasons = Object.entries(report.rejected)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([reason, count]) => `${reason}:${count}`)
      .join(" ");
    log.info(
      "ExamBank ingest",
      `${report.source}: papers ${report.papersSeen}, questions seen ${report.questionsSeen}, accepted ${report.accepted}${reasons ? ` — rejects: ${reasons}` : ""}`
    );
  }

  // ── insert ──
  let inserted = 0;
  let skipped = 0;
  if (allRows.length > 0) {
    ({ inserted, skipped } = await insertQuestions(allRows));
    log.database(
      "ExamBank ingest",
      `questions inserted=${inserted} skipped(dup hash)=${skipped} of ${allRows.length} accepted`
    );
  } else {
    log.warn("ExamBank ingest", "no rows accepted from any source — nothing inserted");
  }

  // ── catalog row + final coverage tables from the DB ──
  const { years, rowCount } = await upsertExamRow();
  const bySubject = await prisma.examBankQuestion.groupBy({
    by: ["subjectId"],
    where: { examSlug: EXAM_SLUG },
    _count: { _all: true },
  });
  const byYear = await prisma.examBankQuestion.groupBy({
    by: ["year"],
    where: { examSlug: EXAM_SLUG },
    _count: { _all: true },
  });

  // ALL writes done → drop the 5-minute catalog count cache (bankService).
  invalidateExamBankCache();

  log.success("ExamBank ingest", {
    summary: EXAM_SLUG,
    sourcesFailed: failures.map((failure) => failure.source),
    accepted: allRows.length,
    inserted,
    skippedDuplicates: skipped,
    totalBankQuestions: rowCount,
    years,
    perSubject: Object.fromEntries(bySubject.map((row) => [row.subjectId ?? "(none)", row._count._all])),
    perYear: Object.fromEntries(byYear.map((row) => [row.year ?? "(null)", row._count._all])),
  });
}

// ─── CLI entry ──────────────────────────────────────────────────────────────

if (require.main === module) {
  main()
    .then(() => prisma.$disconnect())
    .catch(async (error) => {
      log.error("ExamBank ingest FAILED", error instanceof Error ? error.stack ?? error.message : error);
      await prisma.$disconnect().catch(() => undefined);
      process.exitCode = 1;
    });
}

export { PDF_SOURCES, SUBJECTS, main as runJambIngest };
