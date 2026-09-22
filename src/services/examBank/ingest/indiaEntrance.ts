/**
 * India entrance-exam ingester — NEET-UG + JEE Main past questions for the
 * exam bank (spec: docs/EXAM_BANK_INTEGRATION_PLAN.md §2 "in-nta").
 *
 * Targets (source id in-nta, license official-pyq — NTA publishes its PYQs):
 *   neet-ug  'NEET-UG (Medical Entrance)' — subjects physics / chemistry /
 *            biology (botany+zoology fold into biology). ~180 MCQs per paper.
 *   jee-main 'JEE Main' — subjects physics / chemistry / mathematics.
 *            MCQs ONLY: numerical-value (grid-in) and multi-select items are
 *            skipped (bank schema needs exactly-one-answer with options).
 *
 * SOURCE RESEARCH 2026-09-21 (what this ingester actually rides, and why):
 *   - docs.aglasem.com NEET question-paper portal: the 67 PDFs are IMAGE-ONLY
 *     scans (1454 chars of text across 50 pages) → unusable for extraction.
 *     The portal's NTA final-answer-key PDFs ARE clean text, but a key without
 *     extractable questions is unusable alone.
 *   - HuggingFace Abhay557/indian-exams-rawdata (jeemains 2002–2025): raw
 *     shift-paper PDFs, no answer keys anywhere in the repo; the datasets-server
 *     /rows API 500s on a corrupt gate/2007 PDF; paper text drops all inline
 *     math (image glyphs). Delivered = not used; see report.
 *   - questions.examside.com (CHOSEN): SvelteKit SSR data endpoints
 *     (/__data.json) expose the complete NTA PYQ corpus for both exams with
 *     options, official correct options and worked explanations — NEET/AIPMT
 *     papers 2000→2026 and JEE Main/AIEEE papers 2002→2026, every shift.
 *     Transport: indiaEntranceExamside.ts; MathJax-SVG math is rebuilt to text
 *     by indiaEntranceHtml.ts.
 *
 * Quality gates (skip, never guess):
 *   - no correct option / bonus / multi-select → reject (hard rule: never
 *     insert without an answer key; MSQs have no single answer);
 *   - <img> anywhere in stem/options → figure-ref rejection;
 *   - math containers that fail SVG reconstruction → math-unrenderable
 *     rejection (same family: content not recoverable as text);
 *   - everything still passes normalize.toCanonicalQuestion.
 *
 * Idempotent by contentHash (pre-filtered findMany + chunked createMany —
 * MongoDB has no createMany skipDuplicates; same approach as every other
 * ingester). Parsed pages cached under .cache/exambank/indiaEntrance/ so a
 * rerun never re-crawls. After ALL writes the catalog count cache is dropped.
 *
 * Run:  npx tsx --env-file .env.development.local src/services/examBank/ingest/indiaEntrance.ts
 * (a.k.a. npm run ingest:india-entrance)
 */

import { Prisma } from "@prisma/client";
import prisma from "@/config/db/prisma";
import log from "@/utils/chalkLogger";
import { hashQuestion, toCanonicalQuestion, type CanonicalQuestion } from "../normalize";
import { ALLOWED_SOURCES, assertSourceAllowed } from "../licenseGate";
import { invalidateExamBankCache } from "../bankService";
import { examsideHtmlToText, hasImageMarker, hasInvalidUtf16, hasUnrenderedMath, sanitizeForBson } from "./indiaEntranceHtml";
import {
  fetchQuestionWindow,
  listPaperQuestions,
  listPapers,
  type ExamsideExam,
  type ExamsidePaper,
  type ExamsideQuestion,
  type ExamsideQuestionRef,
} from "./indiaEntranceExamside";

// ─── Config ─────────────────────────────────────────────────────────────────

const SOURCE_ID = "in-nta";
const INSERT_CHUNK = 500;
const PAPER_CONCURRENCY = 2; // overlaps network latency; spacing stays global
/** Stride of the 4-question window served per question page. */
const WINDOW_STRIDE = 4;

interface SubjectSpec {
  id: string;
  name: string;
}

interface ExamSpec {
  slug: string;
  name: string;
  category: string;
  region: string;
  examside: ExamsideExam;
  subjects: SubjectSpec[];
  /** Paper-year filter for this exam's archive. */
  includePaper: (paper: ExamsidePaper) => boolean;
}

const EXAMS: ExamSpec[] = [
  {
    slug: "neet-ug",
    name: "NEET-UG (Medical Entrance)",
    category: "undergraduate",
    region: "IN",
    examside: "medical/neet",
    subjects: [
      { id: "physics", name: "Physics" },
      { id: "chemistry", name: "Chemistry" },
      { id: "biology", name: "Biology (Botany & Zoology)" },
    ],
    // NEET-era papers (2013+) — the aglasem archive scope.
    includePaper: (paper) => paper.year >= 2013,
  },
  {
    slug: "jee-main",
    name: "JEE Main",
    category: "undergraduate",
    region: "IN",
    examside: "jee/jee-main",
    subjects: [
      { id: "physics", name: "Physics" },
      { id: "chemistry", name: "Chemistry" },
      { id: "mathematics", name: "Mathematics" },
    ],
    // NTA online-shift era 2020–2026 (the jee-main.in archive scope).
    includePaper: (paper) => paper.year >= 2020 && paper.year <= 2026,
  },
];

/** examside subject → bank subjectId (botany/zoology defensive fold). */
function bankSubjectId(examsideSubject: string, exam: ExamSpec): string | null {
  const normalized = examsideSubject.toLowerCase();
  if (normalized === "botany" || normalized === "zoology" || normalized === "biology") {
    return exam.slug === "neet-ug" ? "biology" : null;
  }
  if (normalized === "physics") return "physics";
  if (normalized === "chemistry") return "chemistry";
  if (normalized === "mathematics" || normalized === "maths" || normalized === "math") return "mathematics";
  return null;
}

const MONTHS: Record<string, string> = {
  january: "jan", february: "feb", march: "mar", april: "apr", may: "may", june: "jun",
  july: "jul", august: "aug", september: "sep", october: "oct", november: "nov", december: "dec",
};

/**
 * Compress an ExamSide paper key into a short, human-readable sourceRef tag.
 *   jee-main-2024-online-27th-january-morning-shift → jeemain-2024-jan27-s1
 *   neet-2022-phase-2                              → neet-2022-p2
 */
export function compressPaperKey(key: string): string {
  let tag = key.toLowerCase();
  tag = tag.replace(/^jee-main-/, "jeemain-");
  tag = tag.replace(/-online-/, "-");
  tag = tag.replace(/-(\d{1,2})(?:st|nd|rd|th)-([a-z]+)-/, (_m, day: string, month: string) => `-${MONTHS[month] ?? month}${Number(day)}-`);
  tag = tag.replace(/-morning-(?:shift|slot)$/, "-s1").replace(/-evening-(?:shift|slot)$/, "-s2");
  tag = tag.replace(/-(?:afternoon|night)-(?:shift|slot)$/, "-s3");
  tag = tag.replace(/-phase-(\d)$/, "-p$1");
  tag = tag.replace(/-re-examination$/, "-re");
  tag = tag.replace(/[^a-z0-9-]+/g, "");
  return tag;
}

// ─── Gates + row building ───────────────────────────────────────────────────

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

/**
 * Control chars = extraction artifacts — skip rather than store garbage.
 * (Tab/newline/carriage-return are allowed; the rest of C0 is not.)
 */
function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 32 && code !== 9 && code !== 10 && code !== 13) return true;
    if (code === 127) return true;
  }
  return false;
}

const STEM_MAX = 2000;
const OPTION_MAX = 600;
const EXPLANATION_MAX = 4000;

function cleanExplanation(html: string | null): string | null {
  if (!html) return null;
  const text = sanitizeForBson(
    examsideHtmlToText(html)
      .replace(/▁/g, " ")
      .replace(/⟨img⟩/g, " ")
  );
  if (!text) return null;
  return text.length > EXPLANATION_MAX ? `${text.slice(0, EXPLANATION_MAX).trimEnd()}…` : text;
}

function buildRow(
  exam: ExamSpec,
  question: ExamsideQuestion,
  number: number
): { ok: true; row: QuestionRow } | { ok: false; reason: string } {
  const reject = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

  if (question.type !== "mcq") return reject("non-mcq"); // numerical-value / grid-in / other formats
  if (question.isOutOfSyllabus) return reject("out-of-syllabus");
  if (question.correctIdentifiers.length === 0) return reject("no-answer-key"); // hard rule — bonus/dropped keys
  if (question.correctIdentifiers.length > 1) return reject("multi-answer"); // MSQ: no single answer

  const subjectId = bankSubjectId(question.subject, exam);
  if (!subjectId) return reject("unexpected-subject");
  if (!exam.subjects.some((subject) => subject.id === subjectId)) return reject("unexpected-subject");

  const stemParts: string[] = [];
  if (question.comprehension) stemParts.push(examsideHtmlToText(question.comprehension));
  if (question.direction) stemParts.push(examsideHtmlToText(question.direction));
  stemParts.push(examsideHtmlToText(question.content));
  // BSON requires valid UTF-8 — a single lone surrogate (MathJax emits them
  // for some glyph code points) kills the whole createMany batch, so every
  // stored surface is sanitized BEFORE hashing/storing.
  const stem = sanitizeForBson(stemParts.filter(Boolean).join(" || "));
  if (!stem) return reject("empty-stem");

  const options = question.options.map((option) => sanitizeForBson(examsideHtmlToText(option.content)));
  const surfaces = [stem, ...options];

  // Paranoia gate: anything still not round-trippable as UTF-8 is skipped.
  if (surfaces.some(hasInvalidUtf16)) return reject("malformed-utf8");

  if (surfaces.some(hasImageMarker)) return reject("figure-ref");
  if (surfaces.some(hasUnrenderedMath)) return reject("math-unrenderable");
  if (surfaces.some(hasControlChars)) return reject("control-chars");
  if (stem.length > STEM_MAX) return reject("stem-too-long");
  if (options.some((option) => option.length > OPTION_MAX)) return reject("option-too-long");

  // Correct option: identifiers are letters ('A'–'D') or digits ('1'–'4').
  // Resolve to a 0-based index so either alphabet joins the options safely.
  const rawCorrect = question.correctIdentifiers[0] ?? "";
  let correctIndex = question.options.findIndex((option) => option.identifier.toUpperCase() === rawCorrect.toUpperCase());
  if (correctIndex < 0 && /^[1-6]$/.test(rawCorrect)) correctIndex = Number(rawCorrect) - 1;
  if (correctIndex < 0 || correctIndex >= question.options.length) return reject("answer-identifier-mismatch");

  const difficulty =
    question.difficulty === "easy" || question.difficulty === "medium" || question.difficulty === "hard"
      ? question.difficulty
      : "medium";

  const canonical = toCanonicalQuestion({
    question: stem,
    options,
    correctOption: correctIndex,
    explanation: cleanExplanation(question.explanation) ?? undefined,
    difficulty,
  });
  if (!canonical.ok) return reject(`canonical: ${canonical.error}`);

  const canonicalQuestion: CanonicalQuestion = canonical.value;
  const year = question.year >= 2000 && question.year <= 2030 ? String(question.year) : null;
  return {
    ok: true,
    row: {
      contentHash: hashQuestion(canonicalQuestion),
      examSlug: exam.slug,
      subjectId,
      year,
      language: "en",
      question: canonicalQuestion.question,
      options: canonicalQuestion.options,
      correctAnswer: canonicalQuestion.correctAnswer,
      explanation: canonicalQuestion.explanation ?? null,
      difficulty: canonicalQuestion.difficulty ?? "medium",
      sourceDataset: SOURCE_ID,
      sourceRef: `${compressPaperKey(question.paperId)}#q${number}`,
    },
  };
}

// ─── DB writes ──────────────────────────────────────────────────────────────

/** Idempotent insert — MongoDB has no createMany skipDuplicates, so pre-filter. */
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
  for (let i = 0; i < toInsert.length; i += INSERT_CHUNK) {
    await prisma.examBankQuestion.createMany({ data: toInsert.slice(i, i + INSERT_CHUNK) });
  }
  return { inserted: toInsert.length, skipped: rows.length - toInsert.length };
}

// ─── Per-paper crawl ────────────────────────────────────────────────────────

interface PaperReport {
  paperKey: string;
  paperTag: string;
  year: number;
  questionsSeen: number;
  accepted: number;
  inserted: number;
  skippedDuplicates: number;
  coverage: string;
  rejected: Record<string, number>;
}

/**
 * Walk the paper's question list in WINDOW_STRIDE strides — each question page
 * returns a 4-question window, so every id lands in exactly one window. Any id
 * still missing afterwards (site glitch) is fetched individually.
 */
async function crawlPaper(exam: ExamSpec, paper: ExamsidePaper): Promise<PaperReport> {
  const report: PaperReport = {
    paperKey: paper.key,
    paperTag: compressPaperKey(paper.key),
    year: paper.year,
    questionsSeen: 0,
    accepted: 0,
    inserted: 0,
    skippedDuplicates: 0,
    coverage: "",
    rejected: {},
  };

  const refs = await listPaperQuestions(exam.examside, paper.key);
  if (refs.length === 0) {
    report.coverage = "no question refs";
    return report;
  }

  const refById = new Map<string, ExamsideQuestionRef>(refs.map((ref) => [ref.id, ref]));
  const seen = new Set<string>();
  const pending: QuestionRow[] = [];

  const absorb = (question: ExamsideQuestion): void => {
    if (seen.has(question.question_id)) return;
    const ref = refById.get(question.question_id);
    seen.add(question.question_id);
    report.questionsSeen++;
    const built = buildRow(exam, question, ref?.number ?? 0);
    if (built.ok) {
      pending.push(built.row);
      report.accepted++;
    } else {
      report.rejected[built.reason] = (report.rejected[built.reason] ?? 0) + 1;
    }
  };

  for (let i = 0; i < refs.length; i += WINDOW_STRIDE) {
    const start = refs[i];
    if (!start) break;
    for (const question of await fetchQuestionWindow(exam.examside, paper.key, start.id)) absorb(question);
  }

  // Coverage safety net: fetch any id the windows skipped.
  const missing = refs.filter((ref) => !seen.has(ref.id));
  for (const ref of missing) {
    for (const question of await fetchQuestionWindow(exam.examside, paper.key, ref.id)) absorb(question);
  }

  report.coverage = `${seen.size}/${refs.length}`;
  if (pending.length > 0) {
    const result = await insertQuestions(pending); // checkpoint per paper
    report.inserted = result.inserted;
    report.skippedDuplicates = result.skipped;
  }
  // Log immediately (not batched at exam end) so a killed run still shows
  // exactly which papers landed — the DB + on-disk cache make resume cheap.
  const reasons = Object.entries(report.rejected)
    .sort((a, b) => b[1] - a[1])
    .map(([reason, count]) => `${reason}:${count}`)
    .join(" ");
  log.info(
    "ExamBank ingest",
    `${exam.slug}/${report.paperTag}: seen ${report.questionsSeen} (coverage ${report.coverage}), accepted ${report.accepted}` +
      `, inserted ${report.inserted}, dup ${report.skippedDuplicates}${reasons ? ` — ${reasons}` : ""}`
  );
  return report;
}

// ─── Catalog rows ───────────────────────────────────────────────────────────

/** Upsert the exam catalog row; subjects/years derived from actual DB rows. */
async function upsertExamRow(exam: ExamSpec): Promise<{ years: string[]; rowCount: number; subjects: SubjectSpec[] }> {
  const rows = await prisma.examBankQuestion.findMany({
    where: { examSlug: exam.slug },
    select: { subjectId: true, year: true },
  });
  const years = [...new Set(rows.map((row) => row.year).filter((year): year is string => Boolean(year)))].sort();
  const subjectIds = new Set(rows.map((row) => row.subjectId).filter((id): id is string => Boolean(id)));
  const subjects = exam.subjects.filter((subject) => subjectIds.has(subject.id));

  const license = ALLOWED_SOURCES[SOURCE_ID]; // keep the catalog row in sync with the gate
  const subjectsJson = subjects as unknown as Prisma.InputJsonValue;
  await prisma.examBankExam.upsert({
    where: { slug: exam.slug },
    update: { name: exam.name, category: exam.category, region: exam.region, subjects: subjectsJson, years, source: SOURCE_ID, license, isActive: true },
    create: {
      slug: exam.slug,
      name: exam.name,
      category: exam.category,
      region: exam.region,
      subjects: subjectsJson,
      years,
      source: SOURCE_ID,
      license,
      isActive: true,
    },
  });

  const rowCount = await prisma.examBankQuestion.count({ where: { examSlug: exam.slug } });
  return { years, rowCount, subjects };
}

// ─── Orchestration ──────────────────────────────────────────────────────────

async function mapWithConcurrency<T, R>(items: T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index] as T);
    }
  });
  await Promise.all(runners);
  return results;
}

async function ingestExam(exam: ExamSpec): Promise<{ reports: PaperReport[]; failures: { paper: string; error: string }[] }> {
  const papers = (await listPapers(exam.examside)).filter(exam.includePaper);
  const years = papers.map((paper) => paper.year).sort((a, b) => a - b);
  log.info(
    "ExamBank ingest",
    `${exam.slug}: ${papers.length} papers selected (${years[0] ?? "?"}–${years[years.length - 1] ?? "?"})`
  );

  const failures: { paper: string; error: string }[] = [];
  const results = await mapWithConcurrency(papers, PAPER_CONCURRENCY, async (paper) => {
    try {
      return await crawlPaper(exam, paper);
    } catch (error) {
      failures.push({ paper: paper.key, error: (error as Error).message });
      log.error("ExamBank ingest", `${exam.slug}/${paper.key} FAILED — ${(error as Error).message}`);
      return null;
    }
  });
  return { reports: results.filter((report): report is PaperReport => report !== null), failures };
}

async function main(): Promise<void> {
  log.service("ExamBank ingest", "India entrance exams (NEET-UG + JEE Main) → exam bank (ExamSide SSR data endpoints)");
  assertSourceAllowed(SOURCE_ID); // license gate before any write

  const allFailures: { exam: string; paper: string; error: string }[] = [];
  for (const exam of EXAMS) {
    const { reports, failures } = await ingestExam(exam);
    for (const failure of failures) allFailures.push({ exam: exam.slug, ...failure });

    // ── per-exam / per-subject / per-year DB counts + catalog row ──
    const { years, rowCount, subjects } = await upsertExamRow(exam);
    log.success("ExamBank ingest", {
      exam: exam.slug,
      source: SOURCE_ID,
      totalInBank: rowCount,
      insertedThisRun: reports.reduce((sum, report) => sum + report.inserted, 0),
      subjects: subjects.map((subject) => subject.id),
      years,
    });

    const grouped = await prisma.examBankQuestion.groupBy({
      by: ["subjectId", "year"],
      where: { examSlug: exam.slug },
      _count: { _all: true },
      orderBy: [{ subjectId: "asc" }, { year: "asc" }],
    });
    const bySubject = new Map<string, string[]>();
    for (const group of grouped) {
      const key = group.subjectId ?? "(none)";
      const list = bySubject.get(key) ?? [];
      list.push(`${group.year ?? "n/a"}:${group._count._all}`);
      bySubject.set(key, list);
    }
    for (const [subjectId, yearCounts] of [...bySubject.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      log.info("ExamBank ingest", `  ${exam.slug}/${subjectId} — ${yearCounts.join(" ")}`);
    }
  }

  for (const failure of allFailures) {
    log.error("ExamBank ingest", `FAILED ${failure.exam}/${failure.paper} — ${failure.error}`);
  }

  // ALL writes done → drop the 5-minute catalog count cache (bankService).
  invalidateExamBankCache();

  log.success("ExamBank ingest", {
    summary: "india-entrance-neet-jee",
    papersFailed: allFailures.length,
  });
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

export { EXAMS, SOURCE_ID as INDIA_ENTRANCE_SOURCE_ID, buildRow as buildIndiaEntranceRow, main as runIndiaEntranceIngest };
