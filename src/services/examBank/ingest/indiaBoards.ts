/**
 * India boards + civil-service ingester — CBSE Class 10/12 board exams and
 * UPSC Civil Services (Prelims) for the exam bank
 * (spec: docs/EXAM_BANK_INTEGRATION_PLAN.md, market-expansion batch).
 *
 * Exams written:
 *   cbse-class-10  'CBSE Class 10 Board Exams'   (secondary, IN, in-cbse)
 *     subjects: mathematics, science, social-science, english
 *   cbse-class-12  'CBSE Class 12 Board Exams'   (secondary, IN, in-cbse)
 *     subjects: mathematics, physics, chemistry, biology, accountancy,
 *               business-studies, economics
 *   upsc-prelims   'UPSC Civil Services (Prelims)' (government, IN, in-upsc)
 *     subjects: general-studies (GS Paper I), csat (GS Paper II)
 *
 * Sources + key-verification design: see ingest/indiaBoardsCbse.ts (official
 * cbseacademic.nic.in sample papers joined to official marking schemes,
 * MCQ sections only, theory counted as skipped) and
 * ingest/indiaBoardsUpsc.ts (dual-mirror key verification — preploop ∧
 * scholarly for GS1, preploop ∧ csat-qbank for CSAT, official-text stem
 * screens for 2013/2023; never a guessed key).
 *
 * Every row passes normalize.toCanonicalQuestion + quality gates (figure
 * refs, control chars, glyph garbage), then lands via an idempotent
 * contentHash pre-filter + chunked createMany (MongoDB has no
 * createMany skipDuplicates). After ALL writes the 5-minute catalog count
 * cache is dropped via invalidateExamBankCache().
 *
 * Run:  npm run ingest:india-boards
 */

import { Prisma } from "@prisma/client";
import prisma from "@/config/db/prisma";
import log from "@/utils/chalkLogger";
import { hashQuestion, toCanonicalQuestion, type CanonicalQuestion } from "../normalize";
import { ALLOWED_SOURCES, assertSourceAllowed } from "../licenseGate";
import { invalidateExamBankCache } from "../bankService";
import { hasExoticGlyphs } from "./indiaBoardsPdf";
import { ingestCbse, type RawQuestion, type SourceReport } from "./indiaBoardsCbse";
import { ingestUpsc } from "./indiaBoardsUpsc";

// ─── Exam catalog ──────────────────────────────────────────────────────────

interface SubjectLabel {
  id: string;
  name: string;
}

interface ExamSpec {
  slug: string;
  name: string;
  category: string;
  region: string;
  sourceId: "in-cbse" | "in-upsc";
  subjects: SubjectLabel[];
}

const EXAMS: ExamSpec[] = [
  {
    slug: "cbse-class-10",
    name: "CBSE Class 10 Board Exams",
    category: "secondary",
    region: "IN",
    sourceId: "in-cbse",
    subjects: [
      { id: "mathematics", name: "Mathematics" },
      { id: "science", name: "Science" },
      { id: "social-science", name: "Social Science" },
      { id: "english", name: "English" },
    ],
  },
  {
    slug: "cbse-class-12",
    name: "CBSE Class 12 Board Exams",
    category: "secondary",
    region: "IN",
    sourceId: "in-cbse",
    subjects: [
      { id: "mathematics", name: "Mathematics" },
      { id: "physics", name: "Physics" },
      { id: "chemistry", name: "Chemistry" },
      { id: "biology", name: "Biology" },
      { id: "accountancy", name: "Accountancy" },
      { id: "business-studies", name: "Business Studies" },
      { id: "economics", name: "Economics" },
    ],
  },
  {
    slug: "upsc-prelims",
    name: "UPSC Civil Services (Prelims)",
    category: "government",
    region: "IN",
    sourceId: "in-upsc",
    subjects: [
      { id: "general-studies", name: "General Studies (GS Paper I)" },
      { id: "csat", name: "CSAT (GS Paper II)" },
    ],
  },
];

// ─── Shared row shape + quality gates ──────────────────────────────────────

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

/** Visual context extracted text cannot carry — skip, don't guess. */
const FIGURE_REF_IN =
  /\b(diagram|diagrams|figure|fig\.?\s*\d|graphs?|chart|flow\s*chart|map (?:below|above|shown)|shown (?:below|above|in the figure|in fig)|drawn (?:below|above)|sketch|picture (?:below|above)|image (?:below|above)|electronic structures of atoms|electron dot structure|structures of atoms (?:are )?shown)\b/i;

/** C0 control chars = unrenderable glyphs. */
// eslint-disable-next-line no-control-regex -- matching control chars is the point
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/;

/**
 * Indic scripts in the ENGLISH CBSE/UPSC papers are font-substitution
 * garbage from PDF extraction (math vectors extracted as Odia/Malayalam,
 * Devanagari bleed) — reject rather than store mojibake.
 */
function hasIndicScript(text: string): boolean {
    for (const char of text) {
      const code = char.codePointAt(0) ?? 0;
      if (code >= 0x0900 && code <= 0x0d7f) return true; // Devanagari → Malayalam blocks
    }
    return false;
  }

function difficultyFor(examSlug: string): "easy" | "medium" | "hard" {
  return examSlug === "upsc-prelims" ? "hard" : "medium";
}

function gateAndBuild(raw: RawQuestion, sourceId: string, report: SourceReport): QuestionRow | null {
  if (!raw.stem) {
    report.rejected["empty-stem"] = (report.rejected["empty-stem"] ?? 0) + 1;
    return null;
  }
  if (raw.stem.length > raw.maxStemLength) {
    report.rejected["stem-too-long"] = (report.rejected["stem-too-long"] ?? 0) + 1;
    return null;
  }
  if (CONTROL_CHARS.test(raw.stem) || raw.options.some((o) => CONTROL_CHARS.test(o))) {
    report.rejected["control-chars"] = (report.rejected["control-chars"] ?? 0) + 1;
    return null;
  }
  if (hasExoticGlyphs(raw.stem) || raw.options.some((o) => hasExoticGlyphs(o))) {
    report.rejected["glyph-garbage"] = (report.rejected["glyph-garbage"] ?? 0) + 1;
    return null;
  }
  if (hasIndicScript(raw.stem) || raw.options.some((o) => hasIndicScript(o))) {
    report.rejected["indic-script-garbage"] = (report.rejected["indic-script-garbage"] ?? 0) + 1;
    return null;
  }
  if (FIGURE_REF_IN.test(raw.stem)) {
    report.rejected["figure-ref"] = (report.rejected["figure-ref"] ?? 0) + 1;
    return null;
  }
  if (raw.options.some((o) => FIGURE_REF_IN.test(o) || !o)) {
    report.rejected["figure-ref-option"] = (report.rejected["figure-ref-option"] ?? 0) + 1;
    return null;
  }

  const canonical = toCanonicalQuestion({
    question: raw.stem,
    options: raw.options,
    correctOption: raw.answerLetter,
    explanation: raw.explanation,
    difficulty: difficultyFor(raw.examSlug),
  });
  if (!canonical.ok) {
    const reason = `canonical: ${canonical.error}`;
    report.rejected[reason] = (report.rejected[reason] ?? 0) + 1;
    return null;
  }

  const question: CanonicalQuestion = canonical.value;
  const exam = EXAMS.find((e) => e.slug === raw.examSlug);
  report.accepted += 1;
  return {
    contentHash: hashQuestion(question),
    examSlug: raw.examSlug,
    subjectId: raw.subjectId,
    year: raw.year,
    language: raw.language,
    question: question.question,
    options: question.options,
    correctAnswer: question.correctAnswer,
    explanation: question.explanation ?? null,
    difficulty: question.difficulty ?? "medium",
    sourceDataset: exam?.sourceId ?? sourceId,
    sourceRef: raw.sourceRef,
  };
}

// ─── DB writes ─────────────────────────────────────────────────────────────

/**
 * Idempotent insert: MongoDB lacks createMany skipDuplicates, so existing
 * contentHashes are pre-filtered (same approach as jamb.ts/regents.ts),
 * giving exact inserted/skipped counts.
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

/** Catalog rows; years derived from the rows actually in the DB. */
async function upsertExamRows(): Promise<Record<string, { years: string[]; rowCount: number }>> {
  const out: Record<string, { years: string[]; rowCount: number }> = {};
  for (const exam of EXAMS) {
    const yearRows = await prisma.examBankQuestion.findMany({
      where: { examSlug: exam.slug },
      select: { year: true },
      distinct: ["year"],
    });
    const years = yearRows.map((row) => row.year).filter((year): year is string => Boolean(year)).sort();
    // Advertise only subjects that actually have ≥1 ingested question — e.g.
    // cbse-class-10 social-science parses but its MS keys never resolve, and
    // listing it would make the catalog promise an empty 404 filter.
    const subjectRows = await prisma.examBankQuestion.groupBy({
      by: ["subjectId"],
      where: { examSlug: exam.slug },
    });
    const subjectsWithRows = new Set(subjectRows.map((row) => row.subjectId).filter((s): s is string => Boolean(s)));
    const liveSubjects = exam.subjects.filter((subject) => subjectsWithRows.has(subject.id));
    const subjectsJson = liveSubjects as unknown as Prisma.InputJsonValue;
    await prisma.examBankExam.upsert({
      where: { slug: exam.slug },
      update: { subjects: subjectsJson, years, source: exam.sourceId, license: ALLOWED_SOURCES[exam.sourceId], isActive: true },
      create: {
        slug: exam.slug,
        name: exam.name,
        category: exam.category,
        region: exam.region,
        subjects: subjectsJson,
        years,
        source: exam.sourceId,
        license: ALLOWED_SOURCES[exam.sourceId],
        isActive: true,
      },
    });
    const rowCount = await prisma.examBankQuestion.count({ where: { examSlug: exam.slug } });
    out[exam.slug] = { years, rowCount };
  }
  return out;
}

// ─── Orchestration ─────────────────────────────────────────────────────────

async function main(): Promise<void> {
  log.service("ExamBank ingest", "India boards (CBSE 10/12) + UPSC Prelims → exam bank (in-cbse / in-upsc)");
  assertSourceAllowed("in-cbse");
  assertSourceAllowed("in-upsc");

  const failures: { source: string; error: string }[] = [];
  const reports: SourceReport[] = [];
  const allRows: QuestionRow[] = [];

  const reportBySource = new Map<string, SourceReport>();
  for (const [label, ingest, sourceId] of [
    ["CBSE", ingestCbse, "in-cbse"],
    ["UPSC", ingestUpsc, "in-upsc"],
  ] as const) {
    try {
      const result = await ingest();
      for (const report of result.reports) reportBySource.set(report.source, report);
      for (const raw of result.rows) {
        const report = reportBySource.get(raw.reportSource);
        if (!report) continue;
        const row = gateAndBuild(raw, sourceId, report);
        if (row) allRows.push(row);
      }
      reports.push(...result.reports);
      failures.push(...result.failures);
    } catch (error) {
      failures.push({ source: label, error: (error as Error).message });
      log.error("ExamBank ingest", `${label} ingest FAILED — ${(error as Error).message}`);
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
      `questions inserted=${inserted} skipped(dup hash)=${skipped} of ${allRows.length} gate-passed`
    );
  } else {
    log.warn("ExamBank ingest", "no rows accepted from any source — nothing inserted");
  }

  // ── catalog rows + coverage tables from the DB ──
  const perExam = await upsertExamRows();

  const coverage: Record<string, { bySubject: Record<string, number>; byYear: Record<string, number> }> = {};
  for (const exam of EXAMS) {
    const bySubject = await prisma.examBankQuestion.groupBy({
      by: ["subjectId"],
      where: { examSlug: exam.slug },
      _count: { _all: true },
    });
    const byYear = await prisma.examBankQuestion.groupBy({
      by: ["year"],
      where: { examSlug: exam.slug },
      _count: { _all: true },
    });
    coverage[exam.slug] = {
      bySubject: Object.fromEntries(bySubject.map((row) => [row.subjectId ?? "(none)", row._count._all])),
      byYear: Object.fromEntries(byYear.map((row) => [row.year ?? "(null)", row._count._all])),
    };
  }

  // ALL writes done → drop the 5-minute catalog count cache (bankService).
  invalidateExamBankCache();

  log.success("ExamBank ingest", {
    summary: "india-boards",
    sourcesFailed: failures.map((failure) => failure.source),
    gatePassed: allRows.length,
    inserted,
    skippedDuplicates: skipped,
    perExam,
    coverage,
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

export { EXAMS, main as runIndiaBoardsIngest };
