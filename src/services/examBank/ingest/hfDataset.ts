/**
 * HuggingFace datasets-server ingester — Apache-2.0 question banks fetched
 * over the datasets-server REST /rows API (no file downloads, no new deps).
 *
 * Two sources are configured (both verified Apache-2.0):
 *   - openlifescienceai/medmcqa  → examSlug "medical-entrance-india"
 *     Indian medical-entrance MCQs; `cop` is the 0-based correct index,
 *     `exp` the explanation, `subject_name` becomes subjectId (slugified).
 *     Only `choice_type === "single"` rows are taken.
 *   - deepmind/aqua_rat (config "raw") → examSlug "gre-gmat-quant"
 *     GRE/GMAT-style quantitative MCQs; options arrive letter-prefixed
 *     ("A)21") and `correct` is the letter.
 *
 * Neither dataset carries a year, so question rows keep year null and the
 * catalog rows carry years: [] (the bank API is year-optional).
 *
 * Every row goes through normalize.toCanonicalQuestion; rejects are counted
 * per reason and logged. Inserts are idempotent on contentHash (MongoDB does
 * not support createMany skipDuplicates, so existing hashes are pre-filtered
 * — same approach as the Regents ingester). After ALL writes the catalog
 * count cache is invalidated so GET /exams serves fresh numbers immediately.
 *
 * Run:  npx tsx --env-file .env.development.local src/services/examBank/ingest/hfDataset.ts
 * (a.k.a. npm run ingest:hf)
 */

import { Prisma } from "@prisma/client";
import prisma from "@/config/db/prisma";
import log from "@/utils/chalkLogger";
import { hashQuestion, toCanonicalQuestion, type CanonicalQuestion } from "../normalize";
import { assertSourceAllowed } from "../licenseGate";
import { invalidateExamBankCache } from "../bankService";

// ─── Config ────────────────────────────────────────────────────────────────

const ROWS_URL = "https://datasets-server.huggingface.co/rows";
const PAGE_SIZE = 100; // API maximum
const PAGE_DELAY_MS = 1100; // datasets-server rate-limits aggressively — stay under it
const REQUEST_TIMEOUT_MS = 30_000;
const RETRY_ATTEMPTS = 6;
const CHECKPOINT_EVERY_PAGES = 10; // insert partial progress so a 429 storm never loses rows
const INSERT_CHUNK = 500;

interface SubjectLabel {
  id: string;
  name: string;
}

/** Result of mapping one dataset row, before canonical validation. */
interface MappedRow {
  question: string;
  options: string[];
  correctOption: string | number;
  explanation?: string;
  subjectId: string | null;
}

interface HfDatasetConfig {
  sourceId: string;
  dataset: string;
  configName: string;
  split: string;
  maxRows: number;
  examSlug: string;
  examName: string;
  category: string;
  region: string;
  mapRow: (row: Record<string, unknown>) => { mapped?: MappedRow; skip?: string };
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

const MEDMCQA: HfDatasetConfig = {
  sourceId: "hf-medmcqa",
  dataset: "openlifescienceai/medmcqa",
  configName: "default",
  split: "train",
  maxRows: 20_000,
  examSlug: "medical-entrance-india",
  examName: "Indian Medical Entrance (NEET-PG / AIIMS)",
  category: "graduate",
  region: "IN",
  mapRow: (row) => {
    if (row.choice_type !== "single") return { skip: "choice_type!=single" };
    const subjectName = typeof row.subject_name === "string" ? row.subject_name.trim() : "";
    return {
      mapped: {
        question: typeof row.question === "string" ? row.question : "",
        options: [row.opa, row.opb, row.opc, row.opd].map((o) => (typeof o === "string" ? o : "")),
        correctOption: typeof row.cop === "number" ? row.cop : -1,
        explanation: typeof row.exp === "string" ? row.exp : undefined,
        subjectId: subjectName ? slugify(subjectName) : null,
      },
    };
  },
};

const AQUA_RAT: HfDatasetConfig = {
  sourceId: "hf-aqua-rat",
  dataset: "deepmind/aqua_rat",
  configName: "raw",
  split: "train",
  maxRows: 10_000,
  examSlug: "gre-gmat-quant",
  examName: "GRE / GMAT Quantitative Practice",
  category: "graduate",
  region: "global",
  mapRow: (row) => {
    const options = Array.isArray(row.options)
      ? row.options.map((option) =>
          typeof option === "string" ? option.replace(/^\s*[A-E]\)\s*/, "").trim() : ""
        )
      : [];
    return {
      mapped: {
        question: typeof row.question === "string" ? row.question : "",
        options,
        correctOption: typeof row.correct === "string" ? row.correct : "",
        explanation: typeof row.rationale === "string" ? row.rationale : undefined,
        subjectId: null,
      },
    };
  },
};

const DATASETS: HfDatasetConfig[] = [MEDMCQA, AQUA_RAT];

// ─── Fetch layer ───────────────────────────────────────────────────────────

interface RowsResponse {
  rows?: { row_idx: number; row: Record<string, unknown> }[];
  num_rows_total?: number;
}

async function fetchRowsPage(
  config: HfDatasetConfig,
  offset: number
): Promise<RowsResponse | null> {
  const url =
    `${ROWS_URL}?dataset=${encodeURIComponent(config.dataset)}` +
    `&config=${encodeURIComponent(config.configName)}&split=${encodeURIComponent(config.split)}` +
    `&offset=${offset}&length=${PAGE_SIZE}`;
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= RETRY_ATTEMPTS; attempt++) {
    try {
      const response = await fetch(url, {
        headers: { Accept: "application/json", "User-Agent": "learnrithm-exambank-ingest" },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (response.ok) return (await response.json()) as RowsResponse;
      // 422 = offset past the end of the split → clean stop
      if (response.status === 422) return null;
      if (response.status === 429) {
        // Respect Retry-After when present (clamped); 429s burn a quota
        // window, so fall back to an escalating cooldown.
        const retryAfter = Number(response.headers.get("retry-after"));
        const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(Math.max(retryAfter * 1000, 5_000), 60_000)
          : Math.min(10_000 * attempt, 60_000);
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        lastError = new Error("HTTP 429 rate limited");
        continue;
      }
      throw new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
      if (attempt < RETRY_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
      }
    }
  }
  throw new Error(`${config.dataset} rows @${offset} failed after ${RETRY_ATTEMPTS} attempts: ${(lastError as Error).message}`);
}

// ─── Row building ──────────────────────────────────────────────────────────

interface QuestionRow {
  contentHash: string;
  examSlug: string;
  subjectId: string | null;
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

function buildQuestionRow(
  config: HfDatasetConfig,
  mapped: MappedRow,
  rowIndex: number
): { ok: true; row: QuestionRow } | { ok: false; reason: string } {
  const canonical = toCanonicalQuestion({
    question: mapped.question,
    options: mapped.options,
    correctOption: mapped.correctOption,
    explanation: mapped.explanation,
    difficulty: "medium", // no reliable difficulty signal in either dataset
  });
  if (!canonical.ok) return { ok: false, reason: `canonical: ${canonical.error}` };

  const question: CanonicalQuestion = canonical.value;
  return {
    ok: true,
    row: {
      contentHash: hashQuestion(question),
      examSlug: config.examSlug,
      subjectId: mapped.subjectId,
      year: null,
      language: "en",
      question: question.question,
      options: question.options,
      correctAnswer: question.correctAnswer,
      explanation: question.explanation ?? null,
      difficulty: question.difficulty ?? "medium",
      sourceDataset: config.sourceId,
      sourceRef: `${config.dataset}:${rowIndex}`,
    },
  };
}

// ─── DB writes ─────────────────────────────────────────────────────────────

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

async function upsertExamRow(config: HfDatasetConfig, subjects: SubjectLabel[]): Promise<number> {
  const subjectsJson = subjects as unknown as Prisma.InputJsonValue;
  await prisma.examBankExam.upsert({
    where: { slug: config.examSlug },
    update: { subjects: subjectsJson, years: [], source: config.sourceId, license: "apache-2.0", isActive: true },
    create: {
      slug: config.examSlug,
      name: config.examName,
      category: config.category,
      region: config.region,
      subjects: subjectsJson,
      years: [],
      source: config.sourceId,
      license: "apache-2.0",
      isActive: true,
    },
  });
  return prisma.examBankQuestion.count({ where: { examSlug: config.examSlug } });
}

// ─── Orchestration ─────────────────────────────────────────────────────────

interface DatasetReport {
  dataset: string;
  examSlug: string;
  rowsSeen: number;
  accepted: number;
  rejected: Record<string, number>;
  inserted: number;
  skippedDuplicates: number;
  totalInBank: number;
}

async function ingestDataset(config: HfDatasetConfig): Promise<DatasetReport> {
  assertSourceAllowed(config.sourceId); // license gate before any write

  const report: DatasetReport = {
    dataset: config.dataset,
    examSlug: config.examSlug,
    rowsSeen: 0,
    accepted: 0,
    rejected: {},
    inserted: 0,
    skippedDuplicates: 0,
    totalInBank: 0,
  };
  const subjectNames = new Map<string, string>(); // slug → display name
  let inserted = 0;
  let duplicates = 0;
  let pending: QuestionRow[] = [];
  let pagesSinceCheckpoint = 0;

  /**
   * Checkpoint insert: partial progress lands in the DB (idempotent by
   * contentHash), so a mid-run rate-limit failure never loses fetched rows.
   */
  const checkpoint = async (): Promise<void> => {
    if (pending.length === 0) return;
    const result = await insertQuestions(pending);
    inserted += result.inserted;
    duplicates += result.skipped;
    pending = [];
  };

  for (let offset = 0; offset < config.maxRows; offset += PAGE_SIZE) {
    const page = await fetchRowsPage(config, offset);
    if (!page || !page.rows || page.rows.length === 0) break;

    for (const entry of page.rows) {
      if (report.rowsSeen >= config.maxRows) break;
      report.rowsSeen++;
      const { mapped, skip } = config.mapRow(entry.row);
      if (skip || !mapped) {
        const reason = skip ?? "unmapped";
        report.rejected[reason] = (report.rejected[reason] ?? 0) + 1;
        continue;
      }
      const built = buildQuestionRow(config, mapped, entry.row_idx);
      if (!built.ok) {
        report.rejected[built.reason] = (report.rejected[built.reason] ?? 0) + 1;
        continue;
      }
      pending.push(built.row);
      report.accepted++;
      const rawSubject = entry.row.subject_name;
      if (built.row.subjectId && typeof rawSubject === "string" && rawSubject.trim()) {
        if (!subjectNames.has(built.row.subjectId)) subjectNames.set(built.row.subjectId, rawSubject.trim());
      }
    }

    pagesSinceCheckpoint++;
    if (pagesSinceCheckpoint >= CHECKPOINT_EVERY_PAGES) {
      await checkpoint();
      pagesSinceCheckpoint = 0;
      log.info(
        "ExamBank ingest",
        `${config.dataset}: fetched ${report.rowsSeen}/${config.maxRows} (accepted ${report.accepted}, inserted ${inserted})`
      );
    }
    if (report.rowsSeen >= config.maxRows || page.rows.length < PAGE_SIZE) break;
    await new Promise((resolve) => setTimeout(resolve, PAGE_DELAY_MS));
  }

  await checkpoint();
  report.inserted = inserted;
  report.skippedDuplicates = duplicates;

  const subjects: SubjectLabel[] = [...subjectNames.entries()]
    .map(([id, name]) => ({ id, name }))
    .sort((a, b) => a.id.localeCompare(b.id));
  report.totalInBank = await upsertExamRow(config, subjects);

  return report;
}

async function main(): Promise<void> {
  log.service("ExamBank ingest", "HuggingFace datasets-server → exam bank (Apache-2.0 sources)");

  const reports: DatasetReport[] = [];
  const failures: { dataset: string; error: string }[] = [];
  for (const config of DATASETS) {
    try {
      reports.push(await ingestDataset(config));
    } catch (error) {
      failures.push({ dataset: config.dataset, error: (error as Error).message });
      log.error("ExamBank ingest", `${config.dataset} FAILED — ${(error as Error).message}`);
    }
  }

  for (const report of reports) {
    const reasons = Object.entries(report.rejected)
      .sort((a, b) => b[1] - a[1])
      .map(([reason, count]) => `${reason}:${count}`)
      .join(" ");
    log.info(
      "ExamBank ingest",
      `${report.dataset} → ${report.examSlug}: seen ${report.rowsSeen}, accepted ${report.accepted}, inserted ${report.inserted}, dup-skipped ${report.skippedDuplicates}, bank total ${report.totalInBank}`
    );
    if (reasons) log.info("ExamBank ingest", `  rejections — ${reasons}`);
  }

  // ALL writes done → drop the 5-minute catalog count cache (bankService).
  invalidateExamBankCache();

  log.success("ExamBank ingest", {
    summary: "hf-datasets",
    datasets: reports.length,
    failures: failures.length,
    inserted: reports.reduce((sum, report) => sum + report.inserted, 0),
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

export { DATASETS, MEDMCQA, AQUA_RAT, main as runHfIngest };
