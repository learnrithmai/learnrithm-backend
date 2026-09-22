/**
 * ExamSide transport for the India-entrance ingester (ingest/indiaEntrance.ts).
 *
 * questions.examside.com is a SvelteKit app whose SSR data endpoints are open
 * JSON — appending `/__data.json` to any route returns the devalue-serialized
 * page payload via plain HTTP (no browser, no JS). Verified 2026-09-21:
 *
 *   GET /past-years/year-wise/<group>/<exam>/__data.json
 *     → papers grouped by year: { key, title, year, date, pyq.count }
 *   GET /past-years/year-wise/<group>/<exam>/<paperKey>/__data.json
 *     → ALL question ids for the paper, grouped by subject (Biology /
 *       Chemistry / Physics …), stems only.
 *   GET /past-years/year-wise/<group>/<exam>/<paperKey>/<questionId>/__data.json
 *     → a window of FOUR consecutive questions of the paper (requested id +
 *       next three) with the full body: options, correct_options, explanation,
 *       difficulty, type ('mcq' | numerical | …), subject, year.
 *
 * The stride-4 window means a 200-question NEET paper costs ~50 requests, and
 * every window start is deterministic (index 0, 4, 8, … in the paper's id
 * list), so coverage is verifiable and gaps can be re-fetched individually.
 *
 * Bodies embed MathJax SVG math — converted to text by indiaEntranceHtml.ts.
 *
 * Fetches are cache-first (`.cache/exambank/indiaEntrance/`) so reruns never
 * re-hit the site, rate-limited to stay a polite crawler.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

// ─── Types ──────────────────────────────────────────────────────────────────

export type ExamsideExam = "medical/neet" | "jee/jee-main";

export interface ExamsidePaper {
  key: string;
  title: string;
  year: number;
}

export interface ExamsideQuestionRef {
  id: string;
  subject: string;
  /** 1-based position inside the paper (flattened across subject groups). */
  number: number;
}

export interface ExamsideOption {
  identifier: string;
  content: string;
}

export interface ExamsideQuestion {
  question_id: string;
  paperId: string;
  paperTitle: string;
  year: number;
  subject: string;
  type: string;
  difficulty: string | null;
  isOutOfSyllabus: boolean;
  isBonus: boolean;
  content: string; // HTML stem (English)
  options: ExamsideOption[];
  correctIdentifiers: string[];
  explanation: string | null; // HTML
  comprehension: string | null; // shared passage HTML (prepended by caller)
  direction: string | null; // section direction HTML (prepended by caller)
}

// ─── Devalue hydration ──────────────────────────────────────────────────────

/**
 * SvelteKit `__data.json` payloads are devalue arrays: the root `data` array
 * holds every deduplicated value; inside objects/arrays a NUMBER is always an
 * index into that array (negative sentinels mean null), while strings, booleans
 * and null are literals. Object maps keyed "0","1",… that came from arrays are
 * restored as arrays (devalue renders arrays as plain JSON arrays of refs).
 */
function hydrate(values: unknown[], index: number, depth = 0): unknown {
  if (index < 0) return null;
  const value = values[index];
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return value; // leaf number stored at a root index
  if (Array.isArray(value)) return value.map((entry) => (typeof entry === "number" ? hydrate(values, entry, depth + 1) : entry));
  if (typeof value === "object" && depth < 64) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = typeof entry === "number" ? hydrate(values, entry, depth + 1) : entry;
    }
    return out;
  }
  return value;
}

interface DataJson {
  nodes?: { type?: string; data?: unknown[] }[];
}

/** Fetch-and-hydrate the LAST layout node (page payload) of a __data.json. */
function pageRoot(payload: DataJson): Record<string, unknown> | null {
  const node = payload.nodes?.findLast((candidate) => Array.isArray(candidate.data) && candidate.data.length > 0);
  const data = node?.data;
  if (!data || data.length === 0) return null;
  const root = data[0];
  if (root === null || typeof root !== "object" || Array.isArray(root)) return null;
  const hydrated = hydrate(data, 0) as Record<string, unknown>;
  return hydrated ?? null;
}

// ─── Fetch layer (cache-first, rate-limited) ────────────────────────────────

const BASE = "https://questions.examside.com";
const CACHE_DIR = path.resolve(process.cwd(), ".cache", "exambank", "indiaEntrance");
const REQUEST_TIMEOUT_MS = 30_000;
const RETRY_ATTEMPTS = 4;
const MIN_REQUEST_INTERVAL_MS = 320;
/** Bump to invalidate the on-disk page cache when the parser changes. */
export const PARSER_VERSION = 1;

let lastRequestAt = 0;

function cacheKey(url: string): string {
  const slug = url
    .replace(`${BASE}/`, "")
    .replace(/[^a-zA-Z0-9-]+/g, "_")
    .slice(0, 160);
  return path.join(CACHE_DIR, `v${PARSER_VERSION}-${createHash("sha1").update(url).digest("hex").slice(0, 10)}-${slug}.json`);
}

async function politeDelay(): Promise<void> {
  const wait = MIN_REQUEST_INTERVAL_MS - (Date.now() - lastRequestAt);
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  lastRequestAt = Date.now();
}

/** Cached JSON fetch; returns null on 404 (soft end), throws after retries. */
async function fetchExamsideJson(urlPath: string): Promise<DataJson | null> {
  await mkdir(CACHE_DIR, { recursive: true });
  const file = cacheKey(urlPath);
  try {
    const cached = await readFile(file, "utf8");
    const parsed = JSON.parse(cached) as DataJson;
    if (Array.isArray(parsed.nodes)) return parsed;
  } catch {
    // not cached
  }
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= RETRY_ATTEMPTS; attempt++) {
    try {
      await politeDelay();
      const response = await fetch(`${BASE}${urlPath}`, {
        headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0 (learnrithm-exambank-ingest)" },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (response.status === 404) return null;
      if (response.status === 429) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(8000 * attempt, 30_000)));
        lastError = new Error("HTTP 429 rate limited");
        continue;
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const text = await response.text();
      const parsed = JSON.parse(text) as DataJson;
      if (!Array.isArray(parsed.nodes)) throw new Error("unexpected payload shape (no nodes)");
      await writeFile(file, text).catch(() => undefined);
      return parsed;
    } catch (error) {
      lastError = error;
      if (attempt < RETRY_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
    }
  }
  throw new Error(`${urlPath} failed after ${RETRY_ATTEMPTS} attempts: ${(lastError as Error).message}`);
}

// ─── Payload mapping ────────────────────────────────────────────────────────

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Year-wise index → flat paper list (newest year group first). */
export async function listPapers(exam: ExamsideExam): Promise<ExamsidePaper[]> {
  const payload = await fetchExamsideJson(`/past-years/year-wise/${exam}/__data.json`);
  if (!payload) return [];
  const root = pageRoot(payload);
  const groups = Array.isArray(root?.papers) ? (root?.papers as unknown[]) : [];
  const papers: ExamsidePaper[] = [];
  for (const group of groups) {
    const record = asRecord(group);
    const entries = Array.isArray(record.papers) ? (record.papers as unknown[]) : [];
    for (const entry of entries) {
      const paper = asRecord(entry);
      const year = asNumber(paper.year);
      const key = asString(paper.key);
      if (!key || year === null) continue;
      papers.push({ key, title: asString(paper.title), year });
    }
  }
  return papers;
}

/**
 * Paper page → question refs (flattened in site order; NEET: Biology,
 * Chemistry, Physics / JEE: Chemistry, Mathematics, Physics).
 */
export async function listPaperQuestions(exam: ExamsideExam, paperKey: string): Promise<ExamsideQuestionRef[]> {
  const payload = await fetchExamsideJson(`/past-years/year-wise/${exam}/${paperKey}/__data.json`);
  if (!payload) return [];
  const root = pageRoot(payload);
  const groups = Array.isArray(root?.questions) ? (root?.questions as unknown[]) : [];
  const refs: ExamsideQuestionRef[] = [];
  for (const group of groups) {
    const record = asRecord(group);
    const subject = asString(record.title).toLowerCase();
    const entries = Array.isArray(record.questions) ? (record.questions as unknown[]) : [];
    for (const entry of entries) {
      const id = asString(asRecord(entry).question_id);
      if (!id) continue;
      refs.push({ id, subject, number: refs.length + 1 });
    }
  }
  return refs;
}

function mapQuestion(raw: unknown): ExamsideQuestion | null {
  const q = asRecord(raw);
  const id = asString(q.question_id);
  if (!id) return null;
  const question = asRecord(q.question);
  const en = asRecord(question.en);

  const optionsRaw = Array.isArray(en.options) ? (en.options as unknown[]) : Object.values(asRecord(en.options));
  const options: ExamsideOption[] = [];
  for (const optionRaw of optionsRaw) {
    const option = asRecord(optionRaw);
    const identifier = asString(option.identifier);
    const content = asString(option.content);
    if (identifier) options.push({ identifier, content });
  }

  const correctRaw = Array.isArray(en.correct_options) ? (en.correct_options as unknown[]) : Object.values(asRecord(en.correct_options));

  return {
    question_id: id,
    paperId: asString(q.paperId),
    paperTitle: asString(q.paperTitle),
    year: asNumber(q.year) ?? 0,
    subject: asString(q.subject).toLowerCase(),
    type: asString(q.type).toLowerCase(),
    difficulty: typeof q.difficulty === "string" ? q.difficulty.toLowerCase() : null,
    isOutOfSyllabus: q.isOutOfSyllabus === true,
    isBonus: q.isBonus === true,
    content: asString(en.content),
    options,
    correctIdentifiers: correctRaw.filter((entry): entry is string => typeof entry === "string"),
    explanation: typeof en.explanation === "string" ? en.explanation : null,
    comprehension: typeof en.comprehension === "string" ? en.comprehension : null,
    direction: typeof en.direction === "string" ? en.direction : null,
  };
}

/**
 * Question page → the full question objects in its 4-question window
 * (paper-filtered: the window can bleed past the paper's last question).
 */
export async function fetchQuestionWindow(
  exam: ExamsideExam,
  paperKey: string,
  questionId: string
): Promise<ExamsideQuestion[]> {
  const payload = await fetchExamsideJson(`/past-years/year-wise/${exam}/${paperKey}/${questionId}/__data.json`);
  if (!payload) return [];
  const root = pageRoot(payload);
  const raws = Array.isArray(root?.questions) ? (root?.questions as unknown[]) : [];
  const mapped: ExamsideQuestion[] = [];
  for (const raw of raws) {
    const question = mapQuestion(raw);
    if (question && question.paperId === paperKey) mapped.push(question);
  }
  return mapped;
}
