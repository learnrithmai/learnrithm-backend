/**
 * GATE (India) ingester — official past papers from the HuggingFace archive
 * `Abhay557/indian-exams-rawdata` (CC-BY-4.0 compilation of the IIT/GATE
 * committee's own question papers + official answer keys; source id
 * `in-gate`, license `official-pyq` — see ../licenseGate.ts).
 *
 * TRANSPORT: the datasets-server /rows API is broken for this dataset (the
 * viewer tries to render the PDF feature and dies at row 3 with
 * RowsPostProcessingError), so — exactly like the repo's own parse scripts —
 * we walk the repo tree via the Hub REST API and download the raw PDFs:
 *
 *   gate/<year>/Question_Papers/<CODE>.pdf   (e.g. gate/2023/Question_Papers/CS.pdf)
 *   gate/<year>/Answer_Keys/<CODE>.pdf       (e.g. gate/2023/Answer_Keys/CS.pdf)
 *
 * Keys exist for 2021–2025 only (2007–2020 are keyless → unusable under the
 * never-insert-without-a-key rule). Join is by EXACT filename (CS.pdf↔CS.pdf,
 * CE-1.pdf↔CE-1.pdf); papers without a same-named key are skipped and logged.
 *
 * ANSWER KEYS are fully structured tables — one row per question:
 *   "Q.No Session MCQ|MSQ|NAT Section Key/Range Mark"
 *   e.g. `12  1  MCQ  CS  B  1` / `30  1  NAT  CS  2 to 2 OR 4 to 4  1`
 * which gives the MCQ/MSQ/NAT split, the GA-vs-subject attribution AND the
 * 1-mark/2-mark weight straight from the source (no answer-PDF guessing).
 * 2021 keys are mostly image-only scans (≈48 chars of text) → detected and
 * skipped as `key-no-rows`.
 *
 * SCOPE: MCQs ONLY (single correct letter A–D). MSQ (multi-select) and NAT
 * (numerical-answer-type) are counted and skipped — the canonical question
 * contract has exactly one correct option. MCQ rows keyed "MTA" (marks-to-
 * all, withdrawn questions) are skipped as `mcq-mta`.
 *
 * PARSER (question papers): tolerant line-based split on `Q.<n>` markers
 * (mirrors ingest/jambPdf.ts): section headers ("Q.1 – Q.5 Carry ONE mark
 * Each"), page furniture ("Page 4 of 41", "-- 5 of 69 --", paper title
 * lines) are stripped; options are the ordered `(A)`→`(D)` marker chain.
 * Figure-dependent items are rejected two ways: image options extract as
 * empty text (caught by normalize's unique/non-empty option rules) and stems
 * that reference a shown figure/diagram/circuit are gated explicitly.
 *
 * SUBJECTS come from the key's Section column: GA → `general-aptitude`,
 * anything else → the paper code's subject (CS → `computer-science`, …).
 *
 * Idempotent by contentHash (pre-filtered findMany + chunked createMany —
 * MongoDB has no createMany skipDuplicates). PDFs and extracted text are
 * cached under .cache/exambank/gate/ so reruns don't re-download. After ALL
 * writes the catalog count cache is invalidated (bankService).
 *
 * Part of ingest/gateKcse.ts (npm run ingest:gate-kcse).
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { Prisma } from "@prisma/client";
import prisma from "@/config/db/prisma";
import log from "@/utils/chalkLogger";
import { hashQuestion, toCanonicalQuestion, type CanonicalQuestion } from "../normalize";
import { ALLOWED_SOURCES, assertSourceAllowed } from "../licenseGate";
import { invalidateExamBankCache } from "../bankService";
import { PDFParse } from "pdf-parse";

// ─── Config ────────────────────────────────────────────────────────────────

const REPO = "Abhay557/indian-exams-rawdata";
const TREE_URL = `https://huggingface.co/api/datasets/${REPO}/tree/main/gate?recursive=true`;
const RESOLVE_BASE = `https://huggingface.co/datasets/${REPO}/resolve/main/`;

export const GATE_EXAM = {
  slug: "gate",
  name: "GATE (Graduate Aptitude Test in Engineering)",
  category: "graduate",
  region: "IN",
  sourceId: "in-gate",
} as const;

const CACHE_DIR = path.resolve(process.cwd(), ".cache", "exambank", "gate");
const REQUEST_TIMEOUT_MS = 90_000;
const RETRY_ATTEMPTS = 4;
const PAPER_CONCURRENCY = 3;
const INSERT_CHUNK = 500;
const MAX_STEM_LENGTH = 1500; // GATE data-interpretation stems run long
const MAX_OPTION_LENGTH = 300;
const /** keys always carry 55+ rows; below this the key PDF is a scan/mangled */
  MIN_KEY_ROWS = 30;

/** Paper code → bank subject. Keys name GA explicitly; everything else is the paper's own subject. */
const PAPER_SUBJECTS: Record<string, { id: string; name: string }> = {
  GA: { id: "general-aptitude", name: "General Aptitude" },
  AE: { id: "aerospace-engineering", name: "Aerospace Engineering" },
  AG: { id: "agricultural-engineering", name: "Agricultural Engineering" },
  AR: { id: "architecture-planning", name: "Architecture and Planning" },
  BM: { id: "biomedical-engineering", name: "Biomedical Engineering" },
  BT: { id: "biotechnology", name: "Biotechnology" },
  CE: { id: "civil-engineering", name: "Civil Engineering" },
  CH: { id: "chemical-engineering", name: "Chemical Engineering" },
  CS: { id: "computer-science", name: "Computer Science & Information Technology" },
  CY: { id: "chemistry", name: "Chemistry" },
  DA: { id: "data-science-ai", name: "Data Science & Artificial Intelligence" },
  EC: { id: "electronics-communication", name: "Electronics & Communication Engineering" },
  EE: { id: "electrical-engineering", name: "Electrical Engineering" },
  ES: { id: "environmental-science", name: "Environmental Science & Engineering" },
  EY: { id: "ecology-evolution", name: "Ecology and Evolution" },
  GE: { id: "geomatics-engineering", name: "Geomatics Engineering" },
  GG: { id: "geology-geophysics", name: "Geology and Geophysics" },
  IN: { id: "instrumentation-engineering", name: "Instrumentation Engineering" },
  MA: { id: "mathematics", name: "Mathematics" },
  ME: { id: "mechanical-engineering", name: "Mechanical Engineering" },
  MN: { id: "mining-engineering", name: "Mining Engineering" },
  MT: { id: "metallurgical-engineering", name: "Metallurgical Engineering" },
  NM: { id: "naval-architecture", name: "Naval Architecture & Marine Engineering" },
  PE: { id: "petroleum-engineering", name: "Petroleum Engineering" },
  PH: { id: "physics", name: "Physics" },
  PI: { id: "production-industrial-engineering", name: "Production & Industrial Engineering" },
  ST: { id: "statistics", name: "Statistics" },
  TF: { id: "textile-engineering", name: "Textile Engineering & Fibre Science" },
  XE: { id: "engineering-sciences", name: "Engineering Sciences" },
  XH: { id: "humanities-social-sciences", name: "Humanities & Social Sciences" },
  XL: { id: "life-sciences", name: "Life Sciences" },
};

// ─── Types ─────────────────────────────────────────────────────────────────

interface TreeEntry {
  type: string;
  path: string;
  size?: number;
}

/** One answer-key row from the official key PDF. */
interface KeyRow {
  number: number;
  type: "MCQ" | "MSQ" | "NAT";
  /** Section column: 'GA' or the paper/section code (CS, XL-P, …). */
  section: string;
  /** Raw key text — a single letter for MCQ, list/range otherwise. */
  key: string;
  marks: number;
}

/** One question block lifted from a paper PDF, before quality gates. */
export interface GateQuestionBlock {
  number: number;
  stem: string;
  options: string[];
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
  explanation: string | null;
  difficulty: string;
  sourceDataset: string;
  sourceRef: string;
}

export interface GateIngestReport {
  papersWithKeys: number;
  papersProcessed: number;
  papersSkipped: Record<string, number>;
  keyRows: { mcq: number; msq: number; nat: number; mta: number };
  blocksParsed: number;
  accepted: number;
  rejected: Record<string, number>;
  inserted: number;
  skippedDuplicates: number;
  totalInBank: number;
}

// ─── Fetch + PDF layer (cache-first; reruns must not re-download) ──────────

async function fetchBinary(url: string): Promise<Buffer> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= RETRY_ATTEMPTS; attempt++) {
    try {
      const response = await fetch(url, {
        headers: {
          "User-Agent": "Mozilla/5.0 (learnrithm-exambank-ingest)",
          Accept: "application/pdf,*/*",
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.length < 1024 || buffer.subarray(0, 4).toString("latin1") !== "%PDF") {
        throw new Error(`not a PDF (${buffer.length} bytes)`);
      }
      return buffer;
    } catch (error) {
      lastError = error;
      if (attempt < RETRY_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, attempt * 2500));
    }
  }
  throw new Error(`${url} failed after ${RETRY_ATTEMPTS} attempts: ${(lastError as Error).message}`);
}

async function fetchJson<T>(url: string): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= RETRY_ATTEMPTS; attempt++) {
    try {
      const response = await fetch(url, {
        headers: { Accept: "application/json", "User-Agent": "learnrithm-exambank-ingest" },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return (await response.json()) as T;
    } catch (error) {
      lastError = error;
      if (attempt < RETRY_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
    }
  }
  throw new Error(`${url} failed after ${RETRY_ATTEMPTS} attempts: ${(lastError as Error).message}`);
}

/** Download a repo PDF to the cache (idempotent) and return its bytes. */
async function fetchPdfCached(repoPath: string, cacheName: string): Promise<Buffer> {
  await mkdir(CACHE_DIR, { recursive: true });
  const cachedPath = path.join(CACHE_DIR, cacheName);
  try {
    const cached = await readFile(cachedPath);
    if (cached.length > 1024 && cached.subarray(0, 4).toString("latin1") === "%PDF") return cached;
  } catch {
    // not cached
  }
  const buffer = await fetchBinary(`${RESOLVE_BASE}${repoPath}`);
  await writeFile(cachedPath, buffer).catch(() => undefined);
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

/** Extract with an on-disk text cache (keyed by parser version). */
const TEXT_PARSER_VERSION = 1;
async function extractPdfTextCached(buffer: Buffer, cacheName: string): Promise<string> {
  const textPath = path.join(CACHE_DIR, `${cacheName}.v${TEXT_PARSER_VERSION}.txt`);
  try {
    return await readFile(textPath, "utf8");
  } catch {
    // not cached
  }
  const text = await extractPdfText(buffer);
  await writeFile(textPath, text).catch(() => undefined);
  return text;
}

// ─── Answer-key parsing ────────────────────────────────────────────────────

/**
 * Key rows are whitespace-separated columns (tabs in some years, spaces in
 * others — collapse first). Lazy `key` group + anchored trailing marks so
 * NAT ranges ("2 to 2 OR 4 to 4", "0.70 to 0.72") stay intact.
 */
const KEY_ROW_RE = /^(\d{1,3})\s+(\d{1,2})\s+(MCQ|MSQ|NAT)\s+(\S{1,12})\s+(.+?)\s+(\d+(?:\.\d+)?)$/;

export function parseGateKey(text: string): KeyRow[] {
  const rows: KeyRow[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+/g, " ").trim();
    const match = line.match(KEY_ROW_RE);
    if (!match) continue;
    const number = Number(match[1]);
    if (number < 1 || number > 120) continue;
    rows.push({
      number,
      type: match[3] as KeyRow["type"],
      section: match[4],
      key: match[5].trim(),
      marks: Number(match[6]),
    });
  }
  return rows;
}

// ─── Question-paper parsing ────────────────────────────────────────────────

/** Whole-line furniture stripped from every block (anchored, conservative). */
const NOISE_LINES = [
  /^--\s*\d+\s+of\s+\d+\s*--$/,
  /^Page\s+\d+\s+of\s+\d+\s*$/i,
  /^Organizing Institute\b/i,
  /^Duration:?/i,
  /^Maximum Marks/i,
  /^GATE\s+\d{4}\b/,
  /^General Aptitude(?:\s*\(GA\))?\s*$/i,
  /^Candidate Name|^Registration Number|^Signature|^Examination/i,
  // Paper title lines: "Computer Science and Information Technology (CS)"
  /^[\w&(),.'\-\s]{4,80}\([A-Z]{2}(?:-[A-Z0-9]{1,2})?\)\s*$/,
];

/** Range headers ("Q.1 – Q.5 Carry ONE mark Each") are not questions. */
const SECTION_HEADER_RE = /^Q\.?\s*\d{1,3}\s*(?:–|—|-\s*Q\.?\s*\d{1,3})/i;
const QUESTION_START_RE = /^Q\.?\s*(\d{1,3})(?![\d.\-–—])\s*[.:)\s]?\s*(.*)$/;

/** Ordered `(A)`→`(D)` marker chain inside one question's text. */
const OPTION_MARKER_RE = /\(([A-E])\)\s*/g;

export function parseGatePaper(text: string): { blocks: GateQuestionBlock[]; blocksSeen: number } {
  const cleaned: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, "");
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (NOISE_LINES.some((re) => re.test(trimmed))) continue;
    if (SECTION_HEADER_RE.test(trimmed)) continue;
    cleaned.push(trimmed);
  }

  const rawBlocks: { number: number; lines: string[] }[] = [];
  const seen = new Set<number>();
  for (const line of cleaned) {
    const match = line.match(QUESTION_START_RE);
    const rest = match?.[2] ?? "";
    // A question start's remainder is stem-like text, never a bare numeric
    // run (those are table fragments like "Q.3 8 20" extraction artifacts).
    const restIsStemLike = rest === "" || !/^[0-9][0-9\s.,-]*$/.test(rest);
    if (match && restIsStemLike) {
      const n = Number(match[1]);
      if (n >= 1 && n <= 120 && !seen.has(n)) {
        seen.add(n);
        rawBlocks.push({ number: n, lines: [rest.trim()] });
        continue;
      }
    }
    if (rawBlocks.length > 0) rawBlocks[rawBlocks.length - 1].lines.push(line);
  }

  const blocks: GateQuestionBlock[] = [];
  for (const rawBlock of rawBlocks) {
    const body = rawBlock.lines.join("\n");
    OPTION_MARKER_RE.lastIndex = 0;
    const markers: { letter: string; start: number; end: number }[] = [];
    for (const m of body.matchAll(OPTION_MARKER_RE)) {
      markers.push({ letter: m[1], start: m.index ?? 0, end: (m.index ?? 0) + m[0].length });
    }
    // Longest ordered A→… chain starting from an 'A' marker.
    let best: typeof markers = [];
    for (let i = 0; i < markers.length; i++) {
      if (markers[i].letter !== "A") continue;
      const chain: typeof markers = [markers[i]];
      let expected = "B";
      for (let j = i + 1; j < markers.length && expected <= "E"; j++) {
        if (markers[j].letter === expected) {
          chain.push(markers[j]);
          expected = String.fromCharCode(expected.charCodeAt(0) + 1);
        }
      }
      if (chain.length > best.length) best = chain;
      if (best.length >= 4) break;
    }
    if (best.length === 0) continue;
    const stem = body.slice(0, best[0].start);
    const options = best.map((marker, index) => {
      const end = index + 1 < best.length ? best[index + 1].start : body.length;
      return body.slice(marker.end, end);
    });
    blocks.push({
      number: rawBlock.number,
      stem: stem.replace(/\s+/g, " ").trim(),
      options: options.map((option) => option.replace(/\s+/g, " ").trim()),
    });
  }
  return { blocks, blocksSeen: rawBlocks.length };
}

// ─── Gates + row building ──────────────────────────────────────────────────

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/;

/** Stems that lean on a printed figure/diagram are unanswerable without it. */
const FIGURE_REFERENCE_RE =
  /\b(?:as\s+shown|shown\s+(?:in\s+)?(?:the\s+)?(?:figure|figures|diagram|diagrams|circuit|circuits|graph|graphs|plot|plots|layout|arrangement|configuration)|(?:figure|figures|diagram|diagrams|circuit|circuits|graph|graphs|plot|plots)\s+(?:below|above|shows?|shown)|following\s+(?:figure|figures|diagram|diagrams))\b/i;

function subjectFor(paperCode: string, section: string): { id: string; name: string } | null {
  if (section === "GA") return PAPER_SUBJECTS.GA;
  return PAPER_SUBJECTS[paperCode] ?? null;
}

function buildQuestionRow(
  year: string,
  paperCode: string,
  repoRef: string,
  block: GateQuestionBlock,
  keyRow: KeyRow
): { ok: true; row: QuestionRow } | { ok: false; reason: string } {
  const reject = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

  if (block.options.length < 4) return reject("options-incomplete"); // parse damage / image options
  if (!block.stem) return reject("empty-stem");
  if (block.stem.length > MAX_STEM_LENGTH) return reject("stem-too-long");
  if (block.options.some((option) => option.length > MAX_OPTION_LENGTH)) return reject("option-too-long");
  if (CONTROL_CHARS.test(block.stem) || block.options.some((o) => CONTROL_CHARS.test(o))) {
    return reject("control-chars");
  }
  if (FIGURE_REFERENCE_RE.test(block.stem)) return reject("references-figure");

  const subject = subjectFor(paperCode, keyRow.section);
  if (!subject) return reject(`unknown-section-${keyRow.section}`);

  if (!/^[A-E]$/.test(keyRow.key)) return reject("mcq-key-not-single-letter");

  const canonical = toCanonicalQuestion({
    question: block.stem,
    options: block.options,
    correctOption: keyRow.key,
    difficulty: keyRow.marks >= 2 ? "hard" : "medium", // GATE 2-markers are the harder half by design
  });
  if (!canonical.ok) return reject(`canonical: ${canonical.error}`);

  const question: CanonicalQuestion = canonical.value;
  return {
    ok: true,
    row: {
      contentHash: hashQuestion(question),
      examSlug: GATE_EXAM.slug,
      subjectId: subject.id,
      year,
      language: "en",
      question: question.question,
      options: question.options,
      correctAnswer: question.correctAnswer,
      explanation: null, // official GATE keys carry no rationales
      difficulty: question.difficulty ?? "medium",
      sourceDataset: GATE_EXAM.sourceId,
      sourceRef: repoRef,
    },
  };
}

// ─── DB writes ─────────────────────────────────────────────────────────────

function isUniqueConstraintError(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

/**
 * Insert one chunk, falling back to row-by-row when the contentHash unique
 * index fires — papers run with PAPER_CONCURRENCY>1 and GATE reuses whole GA
 * sections across sessions, so two in-flight papers can race past the
 * findMany pre-filter with the same question. The loser must skip, not die.
 */
async function insertChunk(rows: QuestionRow[]): Promise<number> {
  if (rows.length === 0) return 0;
  try {
    await prisma.examBankQuestion.createMany({ data: rows });
    return rows.length;
  } catch (error) {
    if (!isUniqueConstraintError(error)) throw error;
    let inserted = 0;
    for (const row of rows) {
      try {
        await prisma.examBankQuestion.create({ data: row });
        inserted++;
      } catch (inner) {
        if (isUniqueConstraintError(inner)) continue; // raced — already in
        throw inner;
      }
    }
    return inserted;
  }
}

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
  let inserted = 0;
  for (let i = 0; i < toInsert.length; i += INSERT_CHUNK) {
    inserted += await insertChunk(toInsert.slice(i, i + INSERT_CHUNK));
  }
  return { inserted, skipped: rows.length - inserted };
}

// ─── Per-paper pipeline ────────────────────────────────────────────────────

interface PaperTarget {
  year: string;
  /** Key basename, e.g. "CS.pdf" or "CE-1.pdf" (QP must match exactly). */
  basename: string;
  keyPath: string;
  qpPath: string;
}

function paperCodeOf(basename: string): string {
  return basename.replace(/\.pdf$/i, "").match(/^[A-Z]{2}/)?.[0] ?? "";
}

async function processPaper(
  target: PaperTarget,
  report: GateIngestReport
): Promise<{ accepted: number; inserted: number; duplicates: number }> {
  const paperCode = paperCodeOf(target.basename);
  const cacheId = `${target.year}_${target.basename.replace(/\.pdf$/i, "")}`;

  const keyText = await extractPdfTextCached(await fetchPdfCached(target.keyPath, `${cacheId}_key.pdf`), `${cacheId}_key`);
  const keyRows = parseGateKey(keyText);

  const uniqueNumbers = new Set(keyRows.map((row) => row.number));
  if (keyRows.length < MIN_KEY_ROWS) throw new SkipPaper("key-no-rows"); // image-only / mangled key
  if (uniqueNumbers.size !== keyRows.length) throw new SkipPaper("duplicate-q-numbers");

  const qpText = await extractPdfTextCached(
    await fetchPdfCached(target.qpPath, `${cacheId}_qp.pdf`),
    `${cacheId}_qp`
  );
  const { blocks } = parseGatePaper(qpText);
  report.blocksParsed += blocks.length;
  const byNumber = new Map(blocks.map((block) => [block.number, block]));

  const pending: QuestionRow[] = [];
  for (const keyRow of keyRows) {
    if (keyRow.type === "MSQ") {
      report.keyRows.msq++;
      continue; // multi-select — single-answer contract
    }
    if (keyRow.type === "NAT") {
      report.keyRows.nat++;
      continue; // numerical answer — no options
    }
    if (keyRow.key.toUpperCase() === "MTA") {
      report.keyRows.mta++;
      continue; // marks-to-all (withdrawn) — no single correct option
    }
    report.keyRows.mcq++;

    const block = byNumber.get(keyRow.number);
    if (!block) {
      report.rejected["question-not-parsed"] = (report.rejected["question-not-parsed"] ?? 0) + 1;
      continue;
    }
    const built = buildQuestionRow(
      target.year,
      paperCode,
      `${target.qpPath}#Q${keyRow.number}`,
      block,
      keyRow
    );
    if (built.ok) {
      pending.push(built.row);
      report.accepted++;
    } else {
      report.rejected[built.reason] = (report.rejected[built.reason] ?? 0) + 1;
    }
  }

  const result = await insertQuestions(pending);
  return { accepted: pending.length, inserted: result.inserted, duplicates: result.skipped };
}

/** Control-flow exception: skip this paper, log the reason, keep going. */
class SkipPaper extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "SkipPaper";
  }
}

// ─── Orchestration ─────────────────────────────────────────────────────────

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

async function discoverTargets(): Promise<{ targets: PaperTarget[]; keyYears: string[]; questionPapersTotal: number }> {
  const treeCache = path.join(CACHE_DIR, "tree.json");
  let entries: TreeEntry[];
  try {
    entries = JSON.parse(await readFile(treeCache, "utf8")) as TreeEntry[];
  } catch {
    entries = await fetchJson<TreeEntry[]>(TREE_URL);
    await mkdir(CACHE_DIR, { recursive: true });
    await writeFile(treeCache, JSON.stringify(entries)).catch(() => undefined);
  }

  const keyFiles = entries.filter(
    (e) => e.type === "file" && /^gate\/\d{4}\/Answer_Keys\/[A-Z]{2}(?:-[A-Z0-9]{1,2})?\.pdf$/i.test(e.path)
  );
  const qpFiles = new Set(
    entries
      .filter((e) => e.type === "file" && /^gate\/\d{4}\/Question_Papers\//.test(e.path))
      .map((e) => e.path)
  );

  const targets: PaperTarget[] = [];
  for (const key of keyFiles) {
    const year = key.path.split("/")[1];
    const basename = key.path.split("/").pop() ?? "";
    const qpPath = `gate/${year}/Question_Papers/${basename}`;
    if (!qpFiles.has(qpPath)) continue; // no same-named question paper → cannot join
    targets.push({ year, basename, keyPath: key.path, qpPath });
  }
  targets.sort((a, b) => a.year.localeCompare(b.year) || a.basename.localeCompare(b.basename));
  return { targets, keyYears: [...new Set(keyFiles.map((k) => k.path.split("/")[1]))].sort(), questionPapersTotal: qpFiles.size };
}

export async function runGateIngest(): Promise<GateIngestReport> {
  assertSourceAllowed(GATE_EXAM.sourceId); // license gate before any write

  const report: GateIngestReport = {
    papersWithKeys: 0,
    papersProcessed: 0,
    papersSkipped: {},
    keyRows: { mcq: 0, msq: 0, nat: 0, mta: 0 },
    blocksParsed: 0,
    accepted: 0,
    rejected: {},
    inserted: 0,
    skippedDuplicates: 0,
    totalInBank: 0,
  };

  const { targets, keyYears, questionPapersTotal } = await discoverTargets();
  report.papersWithKeys = targets.length;
  log.info(
    "ExamBank ingest",
    `GATE: ${questionPapersTotal} question papers in archive; answer keys exist for [${keyYears.join(", ")}] ` +
      `(${targets.length} key↔paper exact-name joins to process)`
  );

  const perPaper: { target: string; accepted: number; inserted: number }[] = [];
  await mapWithConcurrency(targets, PAPER_CONCURRENCY, async (target) => {
    const label = `${target.year}/${target.basename}`;
    try {
      const result = await processPaper(target, report);
      report.papersProcessed++;
      report.inserted += result.inserted;
      report.skippedDuplicates += result.duplicates;
      perPaper.push({ target: label, accepted: result.accepted, inserted: result.inserted });
    } catch (error) {
      const reason = error instanceof SkipPaper ? error.message : `error: ${(error as Error).message}`;
      report.papersSkipped[reason] = (report.papersSkipped[reason] ?? 0) + 1;
    }
  });

  // ── per-paper log ──
  for (const paper of perPaper.sort((a, b) => a.target.localeCompare(b.target))) {
    log.info("ExamBank ingest", `  gate ${paper.target}: accepted ${paper.accepted}, inserted ${paper.inserted}`);
  }

  // ── catalog row: subjects/years derived from actual DB rows ──
  const rows = await prisma.examBankQuestion.findMany({
    where: { examSlug: GATE_EXAM.slug },
    select: { subjectId: true, year: true },
  });
  const years = [...new Set(rows.map((row) => row.year).filter((y): y is string => Boolean(y)))].sort();
  const subjectIds = new Set(rows.map((row) => row.subjectId).filter((id): id is string => Boolean(id)));
  const subjects = Object.entries(PAPER_SUBJECTS)
    .filter(([, subject]) => subjectIds.has(subject.id))
    .map(([, subject]) => ({ id: subject.id, name: subject.name }))
    .sort((a, b) => a.id.localeCompare(b.id));

  const subjectsJson = subjects as unknown as Prisma.InputJsonValue;
  await prisma.examBankExam.upsert({
    where: { slug: GATE_EXAM.slug },
    update: {
      name: GATE_EXAM.name,
      category: GATE_EXAM.category,
      region: GATE_EXAM.region,
      subjects: subjectsJson,
      years,
      source: GATE_EXAM.sourceId,
      license: ALLOWED_SOURCES[GATE_EXAM.sourceId],
      isActive: true,
    },
    create: {
      slug: GATE_EXAM.slug,
      name: GATE_EXAM.name,
      category: GATE_EXAM.category,
      region: GATE_EXAM.region,
      subjects: subjectsJson,
      years,
      source: GATE_EXAM.sourceId,
      license: ALLOWED_SOURCES[GATE_EXAM.sourceId],
      isActive: true,
    },
  });

  report.totalInBank = await prisma.examBankQuestion.count({ where: { examSlug: GATE_EXAM.slug } });
  return report;
}

/** DB-derived per-subject × per-year counts for the run report. */
export async function gateDbBreakdown(): Promise<{ subjectId: string | null; year: string | null; count: number }[]> {
  const grouped = await prisma.examBankQuestion.groupBy({
    by: ["subjectId", "year"],
    where: { examSlug: GATE_EXAM.slug },
    _count: { _all: true },
    orderBy: [{ subjectId: "asc" }, { year: "asc" }],
  });
  return grouped.map((group) => ({
    subjectId: group.subjectId,
    year: group.year,
    count: group._count._all,
  }));
}

