/**
 * Post-UTME (Nigerian universities) past-questions ingester — exam bank
 * (spec: docs/EXAM_BANK_INTEGRATION_PLAN.md §3.2, phase 5 "Nigeria gap-fill").
 *
 * Source researched 2026-09-21 — schoolngr.com "Classroom" Post-UTME pool
 * (free, no account): https://www.schoolngr.com/classroom/post-utme/<subject>?page=N
 * Same platform the WAEC/NECO ingester (nigeria.ts) already mines, so this
 * adapter copies that proven pattern (server-rendered MCQ blocks with the
 * answer key embedded as `data-correct="true"`, `?page=N` pagination,
 * .cache/exambank/ page cache, per-subject checkpointed inserts).
 *
 * Differences from the WAEC/NECO pool, verified live 2026-09-21:
 *   - 19 subjects (incl. post-utme-only ones: general-paper, current-affairs,
 *     aptitude-test, history); subject cards listed at /classroom/post-utme.
 *   - NO per-question year badge — the slot carries a label chip that reads
 *     "SchoolNGR Classroom" on every observed page → year stays null.
 *   - Stems are DOUBLE-ESCAPED (`&lt;b&gt;…&lt;br/&gt;`) — Use-of-English
 *     items embed the whole passage, so cleaning must strip → decode →
 *     strip again, and the stem cap is 1200 (not 800) to keep passage items.
 *   - Detail URLs are pool-less (`/classroom/<examId>/<questionId>`), used
 *     verbatim as sourceRef. University-tagged questions (none observed on
 *     this platform — the label chip would carry it) would keep subjectId as
 *     the subject and move the school into sourceRef
 *     (`postutme-<university>#q<questionId>`); no per-university exam slug
 *     is invented.
 *
 * Quality gates (skip, never guess) — same posture as nigeria.ts:
 *   - no data-correct marker → reject (hard rule: never insert without a key);
 *   - <img> inside the block → reject (unanswerable without the figure);
 *   - stems > 1200 chars, empty/duplicate options, control chars → reject;
 *   - everything still passes normalize.toCanonicalQuestion.
 *
 * Idempotent by contentHash (pre-filtered findMany + chunked createMany —
 * MongoDB has no createMany skipDuplicates). A question already banked from
 * the WAEC/NECO/JAMB pools lands on the same hash and is counted as a
 * duplicate skip, never double-inserted. Parsed pages are cached under
 * .cache/exambank/postutme/ so reruns don't re-crawl. After ALL writes the
 * catalog count cache is invalidated.
 *
 * Run:  npx tsx --env-file .env.development.local src/services/examBank/ingest/postutme.ts
 * (a.k.a. npm run ingest:postutme)
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { Prisma } from "@prisma/client";
import prisma from "@/config/db/prisma";
import log from "@/utils/chalkLogger";
import { hashQuestion, toCanonicalQuestion, type CanonicalQuestion } from "../normalize";
import { ALLOWED_SOURCES, assertSourceAllowed } from "../licenseGate";
import { invalidateExamBankCache } from "../bankService";
import { decodeHtmlEntities } from "./nigeria";

// ─── Source config ─────────────────────────────────────────────────────────

const SITE = "https://www.schoolngr.com";
/** schoolngr pool segment: /classroom/post-utme/<subject> */
const POOL = "post-utme";
const CACHE_DIR = path.resolve(process.cwd(), ".cache", "exambank", "postutme");
/** Bump to invalidate the on-disk page cache when the parser changes. */
const PARSER_VERSION = 1;
const REQUEST_TIMEOUT_MS = 30_000;
const RETRY_ATTEMPTS = 3;
const SUBJECT_CONCURRENCY = 3;
const INSERT_CHUNK = 500;
/** Pages per subject pool: core (popular) subjects get a deeper crawl. */
const PAGES_CORE = 60;
const PAGES_ELECTIVE = 30;
/**
 * Use-of-English items embed the whole reading passage in the stem (cleaned
 * length ~860–880 chars on live pages), so the post-utme cap sits higher
 * than nigeria.ts's 800 — still bounded against unparseable markup soup.
 */
const MAX_STEM_LENGTH = 1200;
const CURRENT_YEAR = new Date().getFullYear();

const EXAM_SLUG = "post-utme-nigeria";
const EXAM_NAME = "Post-UTME (Nigerian Universities)";
const EXAM_CATEGORY = "undergraduate";
const EXAM_REGION = "NG";
const SOURCE_ID = "ng-postutme";

interface SubjectSpec {
  /** Canonical bank subjectId (slugify convention — matches nigeria.ts ids). */
  id: string;
  name: string;
  /** schoolngr classroom slug (verified live 2026-09-21). */
  schoolngr: string;
  language: string;
  tier: "core" | "elective";
}

const SUBJECTS: SubjectSpec[] = [
  { id: "english-language", name: "English Language", schoolngr: "english", language: "en", tier: "core" },
  { id: "mathematics", name: "Mathematics", schoolngr: "mathematics", language: "en", tier: "core" },
  { id: "biology", name: "Biology", schoolngr: "biology", language: "en", tier: "core" },
  { id: "chemistry", name: "Chemistry", schoolngr: "chemistry", language: "en", tier: "core" },
  { id: "physics", name: "Physics", schoolngr: "physics", language: "en", tier: "core" },
  { id: "economics", name: "Economics", schoolngr: "economics", language: "en", tier: "core" },
  { id: "government", name: "Government", schoolngr: "government", language: "en", tier: "core" },
  { id: "current-affairs", name: "Current Affairs", schoolngr: "current-affairs", language: "en", tier: "core" },
  { id: "general-paper", name: "General Paper", schoolngr: "general-paper", language: "en", tier: "core" },
  { id: "aptitude-test", name: "Aptitude Test", schoolngr: "aptitude-test", language: "en", tier: "core" },
  { id: "geography", name: "Geography", schoolngr: "geography", language: "en", tier: "elective" },
  { id: "literature-in-english", name: "Literature-in-English", schoolngr: "literature-in-english", language: "en", tier: "elective" },
  { id: "history", name: "History", schoolngr: "history", language: "en", tier: "elective" },
  { id: "crs", name: "Christian Religious Studies", schoolngr: "christian-religious-studies", language: "en", tier: "elective" },
  { id: "irs", name: "Islamic Religious Studies", schoolngr: "islamic-religious-studies", language: "en", tier: "elective" },
  { id: "financial-accounting", name: "Financial Accounting", schoolngr: "accounts-principles-of-accounts", language: "en", tier: "elective" },
  { id: "commerce", name: "Commerce", schoolngr: "commerce", language: "en", tier: "elective" },
  { id: "agricultural-science", name: "Agricultural Science", schoolngr: "agricultural-science", language: "en", tier: "elective" },
  { id: "computer-studies", name: "Computer Studies", schoolngr: "computer-studies", language: "en", tier: "elective" },
];

// ─── Shared types ──────────────────────────────────────────────────────────

/** One question lifted from a schoolngr post-utme listing page, pre-gates. */
export interface PostUtmeQuestion {
  stem: string;
  options: string[];
  /** 'A'–'F' letter of the data-correct option; "" when the key is missing. */
  correctOption: string;
  year: string | null;
  sourceRef: string;
  /** Raw block carried an <img> — figure question, unanswerable as text. */
  hasImage: boolean;
}

interface QuestionRow {
  contentHash: string;
  examSlug: string;
  subjectId: string;
  year: string | null;
  language: string;
  question: string;
  options: string[];
  correctAnswer: string;
  difficulty: string;
  sourceDataset: string;
  sourceRef: string;
}

interface SubjectReport {
  subjectId: string;
  pagesFetched: number;
  pagesCapped: boolean;
  blocksSeen: number;
  accepted: number;
  inserted: number;
  skippedDuplicates: number;
  years: string[];
  rejected: Record<string, number>;
}

// ─── HTML utilities ────────────────────────────────────────────────────────

/**
 * Strip tags + decode entities + collapse whitespace — with a SECOND tag
 * strip after decoding, because post-utme stems arrive double-escaped
 * (`&lt;b&gt;`, `&lt;br/&gt;`) and a single pass would leave literal tag
 * text in the question. Entity decoding is nigeria.ts's exported helper.
 */
function htmlToTextDeep(fragment: string): string {
  const once = decodeHtmlEntities(fragment.replace(/<[^>]+>/g, " "));
  return once.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

/** Slugify an institution label for sourceRef (`University of Lagos` → `university-of-lagos`). */
function slugifyLabel(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

/** Last numeric path segment of a schoolngr detail URL (`/classroom/90/53294` → `53294`). */
function questionIdFromPath(detailPath: string): string | null {
  const ids = detailPath.match(/(\d+)(?:[/?#]|$)/);
  return ids ? ids[1] : null;
}

/**
 * Parse one server-rendered schoolngr post-utme listing page. Blocks look
 * like the WAEC/NECO pool minus the year badge — the slot carries a label
 * chip instead:
 *   <div class="question-block">
 *     <div class="question-title">Question 1: </div>
 *     <div class="question-text">&lt;b&gt;Read the passage…&lt;/b&gt;</div>
 *     <div class="label-text"><a href="#">SchoolNGR Classroom</a></div>
 *     <div class="options quiz-options"><ul>
 *       <li data-option="A"><span class="option-label">A</span> …</li>
 *       <li data-option="D" data-correct="true"><span…>D</span> …</li> …
 *     </ul></div>
 *     <a href="https://www.schoolngr.com/classroom/90/53294" class="view-answer-btn">…</a>
 */
export function parsePostUtmePage(html: string): PostUtmeQuestion[] {
  const questions: PostUtmeQuestion[] = [];
  const blocks = html.split('<div class="question-block">').slice(1);
  for (const rawBlock of blocks) {
    // Truncate at the answer-link anchor so pagination/aside markup can't bleed in.
    const block = rawBlock.slice(0, rawBlock.indexOf("view-answer-btn") + 200);

    const stemMatch = block.match(/<div class="question-text">([\s\S]*?)<\/div>/);
    if (!stemMatch) continue;

    // Year badge slot — absent on every observed post-utme page, but keep
    // the extraction defensive in case schoolngr starts tagging years.
    const yearMatch = block.match(/<div class="question-year"><a[^>]*>[^<]*?(\d{4})\s*</);
    let year: string | null = yearMatch ? yearMatch[1] : null;
    if (year) {
      const numeric = Number(year);
      if (!Number.isInteger(numeric) || numeric < 1970 || numeric > CURRENT_YEAR) year = null;
    }

    // Label chip ("SchoolNGR Classroom" everywhere today). A real university
    // label moves the school into sourceRef — subjectId stays the subject.
    const labelMatch = block.match(/<div class="label-text"><a[^>]*>([^<]+)<\/a>/);
    const label = labelMatch ? labelMatch[1].trim() : "";
    const universityTagged = label.length > 0 && !/schoolngr/i.test(label);

    const hrefMatch = block.match(/class="view-answer-btn"\s+href="([^"]+)"/) ?? block.match(/href="([^"]+)"[^>]*class="view-answer-btn"/);
    const detailPath = hrefMatch ? hrefMatch[1] : "";
    const detailUrl = detailPath ? (detailPath.startsWith("http") ? detailPath : `${SITE}${detailPath}`) : "";
    const questionId = questionIdFromPath(detailPath);

    let sourceRef: string;
    if (universityTagged) {
      const university = slugifyLabel(label) || "university";
      sourceRef = questionId ? `postutme-${university}#q${questionId}` : `postutme-${university}`;
    } else {
      sourceRef = detailUrl || (questionId ? `postutme#q${questionId}` : POOL);
    }

    const options: string[] = [];
    let correctOption = "";
    for (const optionMatch of block.matchAll(
      /<li\s+data-option="([A-F])"([^>]*)>([\s\S]*?)<\/li>/g
    )) {
      const letter = optionMatch[1];
      const attrs = optionMatch[2];
      const body = optionMatch[3].replace(/^\s*<span class="option-label">[A-F]<\/span>/, "");
      options.push(htmlToTextDeep(body));
      if (/data-correct="true"/.test(attrs)) correctOption = letter;
    }

    questions.push({
      stem: htmlToTextDeep(stemMatch[1]),
      options,
      correctOption,
      year,
      sourceRef,
      hasImage: /<img\s/i.test(block),
    });
  }
  return questions;
}

// ─── Gates + row building ──────────────────────────────────────────────────

/** Control chars = extraction artifacts — skip rather than store garbage. */
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/;

function gateAndBuild(scraped: PostUtmeQuestion, subject: SubjectSpec): { ok: true; row: QuestionRow } | { ok: false; reason: string } {
  const reject = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

  if (!scraped.correctOption) return reject("no-answer-key"); // hard rule
  if (!scraped.stem) return reject("empty-stem");
  if (scraped.hasImage) return reject("image-figure");
  if (scraped.stem.length > MAX_STEM_LENGTH) return reject("stem-too-long");
  if (CONTROL_CHARS.test(scraped.stem)) return reject("control-chars");
  if (scraped.options.some((option) => CONTROL_CHARS.test(option))) return reject("control-chars");

  // Use-of-English cloze items render the WHOLE passage once per gap item
  // (numbered gaps "- 1 -", "- 2 -", …) without saying which gap the options
  // belong to — flag the intent instead of guessing the number (nigeria.ts).
  let stem = scraped.stem;
  if (/(^|\s)-\s?\d{1,2}\s?-($|\s)/.test(stem)) {
    stem += " (Choose the option that best completes the numbered gap in the passage.)";
  }

  const canonical = toCanonicalQuestion({
    question: stem,
    options: scraped.options,
    correctOption: scraped.correctOption,
    difficulty: "medium", // no difficulty signal on schoolngr
  });
  if (!canonical.ok) return reject(`canonical: ${canonical.error}`);

  const question: CanonicalQuestion = canonical.value;
  return {
    ok: true,
    row: {
      contentHash: hashQuestion(question),
      examSlug: EXAM_SLUG,
      subjectId: subject.id,
      year: scraped.year,
      language: subject.language,
      question: question.question,
      options: question.options,
      correctAnswer: question.correctAnswer,
      difficulty: question.difficulty ?? "medium",
      sourceDataset: SOURCE_ID,
      sourceRef: scraped.sourceRef,
    },
  };
}

// ─── Fetch + crawl layer ───────────────────────────────────────────────────

async function fetchHtml(url: string): Promise<string> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= RETRY_ATTEMPTS; attempt++) {
    try {
      const response = await fetch(url, {
        headers: {
          "User-Agent": "Mozilla/5.0 (learnrithm-exambank-ingest)",
          Accept: "text/html",
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.text();
    } catch (error) {
      lastError = error;
      if (attempt < RETRY_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, attempt * 1500));
    }
  }
  throw new Error(`${url} failed after ${RETRY_ATTEMPTS} attempts: ${(lastError as Error).message}`);
}

interface CachedPage {
  parserVersion: number;
  questions: PostUtmeQuestion[];
  nextPath: string | null;
}

function cachePath(subjectSlug: string, page: number): string {
  return path.join(CACHE_DIR, `v${PARSER_VERSION}-${POOL}-${subjectSlug}-p${page}.json`);
}

async function loadCachedPage(subjectSlug: string, page: number): Promise<CachedPage | null> {
  try {
    const raw = await readFile(cachePath(subjectSlug, page), "utf8");
    const parsed = JSON.parse(raw) as CachedPage;
    if (parsed.parserVersion !== PARSER_VERSION) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function saveCachedPage(cached: CachedPage, subjectSlug: string, page: number): Promise<void> {
  if (cached.questions.length === 0) return; // don't cache terminal/empty pages
  await writeFile(cachePath(subjectSlug, page), JSON.stringify(cached)).catch(() => undefined);
}

/** Extract the "Next →" pagination target (relative path) from a listing page. */
function extractNextPath(html: string): string | null {
  const match = html.match(/href="([^"]*page=(\d+))"[^>]*>\s*Next/);
  return match ? match[1] : null;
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

// ─── Per-subject crawl ─────────────────────────────────────────────────────

async function crawlSubject(subject: SubjectSpec): Promise<SubjectReport> {
  const report: SubjectReport = {
    subjectId: subject.id,
    pagesFetched: 0,
    pagesCapped: false,
    blocksSeen: 0,
    accepted: 0,
    inserted: 0,
    skippedDuplicates: 0,
    years: [],
    rejected: {},
  };
  const pageCap = subject.tier === "core" ? PAGES_CORE : PAGES_ELECTIVE;
  const seenYears = new Set<string>();
  const pending: QuestionRow[] = [];
  let page = 1;
  let nextPath: string | null = `/classroom/${POOL}/${subject.schoolngr}?page=1`;

  while (nextPath && page <= pageCap) {
    let cached = await loadCachedPage(subject.schoolngr, page);
    let questions: PostUtmeQuestion[];
    if (cached) {
      questions = cached.questions;
      nextPath = cached.nextPath;
    } else {
      const html = await fetchHtml(`${SITE}${nextPath}`);
      questions = parsePostUtmePage(html);
      nextPath = extractNextPath(html);
      cached = { parserVersion: PARSER_VERSION, questions, nextPath };
      await saveCachedPage(cached, subject.schoolngr, page);
    }
    report.pagesFetched++;

    if (questions.length === 0) break; // pool exhausted

    for (const scraped of questions) {
      report.blocksSeen++;
      const built = gateAndBuild(scraped, subject);
      if (built.ok) {
        pending.push(built.row);
        report.accepted++;
        if (built.row.year) seenYears.add(built.row.year);
      } else {
        report.rejected[built.reason] = (report.rejected[built.reason] ?? 0) + 1;
      }
    }

    // Follow strictly increasing page numbers only (loop guard).
    const nextPage = nextPath?.match(/page=(\d+)/);
    if (!nextPage || Number(nextPage[1]) <= page) break;
    page = Number(nextPage[1]);
  }
  report.pagesCapped = page >= pageCap && nextPath !== null;

  // Checkpoint insert per subject — a mid-run crash never loses a finished pool.
  if (pending.length > 0) {
    const result = await insertQuestions(pending);
    report.inserted = result.inserted;
    report.skippedDuplicates = result.skipped;
  }
  report.years = [...seenYears].sort();
  return report;
}

// ─── Catalog row ───────────────────────────────────────────────────────────

interface SubjectLabel {
  id: string;
  name: string;
}

/** Upsert the exam catalog row; subjects/years derived from actual DB rows. */
async function upsertExamRow(): Promise<{ years: string[]; rowCount: number; subjects: SubjectLabel[] }> {
  const rows = await prisma.examBankQuestion.findMany({
    where: { examSlug: EXAM_SLUG },
    select: { subjectId: true, year: true },
  });
  const years = [...new Set(rows.map((row) => row.year).filter((year): year is string => Boolean(year)))].sort();
  const subjectIds = new Set(rows.map((row) => row.subjectId).filter((id): id is string => Boolean(id)));
  const subjects = SUBJECTS.filter((subject) => subjectIds.has(subject.id)).map(({ id, name }) => ({ id, name }));

  const license = ALLOWED_SOURCES[SOURCE_ID]; // keep the catalog row in sync with the gate
  const subjectsJson = subjects as unknown as Prisma.InputJsonValue;
  await prisma.examBankExam.upsert({
    where: { slug: EXAM_SLUG },
    update: { name: EXAM_NAME, category: EXAM_CATEGORY, region: EXAM_REGION, subjects: subjectsJson, years, source: SOURCE_ID, license, isActive: true },
    create: {
      slug: EXAM_SLUG,
      name: EXAM_NAME,
      category: EXAM_CATEGORY,
      region: EXAM_REGION,
      subjects: subjectsJson,
      years,
      source: SOURCE_ID,
      license,
      isActive: true,
    },
  });

  const rowCount = await prisma.examBankQuestion.count({ where: { examSlug: EXAM_SLUG } });
  return { years, rowCount, subjects };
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

async function main(): Promise<void> {
  log.service("ExamBank ingest", "Post-UTME (Nigerian universities) → exam bank (schoolngr.com classroom post-utme pool)");
  assertSourceAllowed(SOURCE_ID); // license gate before any write
  await mkdir(CACHE_DIR, { recursive: true });
  log.info(
    "ExamBank ingest",
    `cache ${CACHE_DIR}; ${SUBJECTS.length} subjects (core ≤${PAGES_CORE} pages, elective ≤${PAGES_ELECTIVE} pages each)`
  );

  const reports: SubjectReport[] = [];
  const failures: { target: string; error: string }[] = [];

  const results = await mapWithConcurrency(SUBJECTS, SUBJECT_CONCURRENCY, async (subject) => {
    try {
      return await crawlSubject(subject);
    } catch (error) {
      failures.push({
        target: `${POOL}/${subject.schoolngr}`,
        error: (error as Error).message,
      });
      return null;
    }
  });
  for (const result of results) if (result) reports.push(result);

  // ── per-subject log ──
  log.service("ExamBank ingest", "── per-subject crawl (accepted / blocks seen, inserted vs dup) ──");
  for (const report of reports.sort((a, b) => a.subjectId.localeCompare(b.subjectId))) {
    const reasons = Object.entries(report.rejected)
      .sort((a, b) => b[1] - a[1])
      .map(([reason, count]) => `${reason}:${count}`)
      .join(" ");
    log.info(
      "ExamBank ingest",
      `${report.subjectId}: pages ${report.pagesFetched}${report.pagesCapped ? " (capped)" : ""}` +
        `, accepted ${report.accepted}/${report.blocksSeen}` +
        `, inserted ${report.inserted}, dup ${report.skippedDuplicates}, years [${report.years.join(",")}]${reasons ? ` — ${reasons}` : ""}`
    );
  }
  for (const failure of failures) {
    log.error("ExamBank ingest", `${failure.target} FAILED — ${failure.error}`);
  }

  // ── per-subject / per-year DB counts + catalog row ──
  const { years, rowCount, subjects } = await upsertExamRow();
  log.success("ExamBank ingest", {
    exam: EXAM_SLUG,
    source: SOURCE_ID,
    totalInBank: rowCount,
    subjects: subjects.map((subject) => subject.id),
    years,
  });

  const grouped = await prisma.examBankQuestion.groupBy({
    by: ["subjectId", "year"],
    where: { examSlug: EXAM_SLUG },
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
    log.info("ExamBank ingest", `  ${EXAM_SLUG}/${subjectId} — ${yearCounts.join(" ")}`);
  }

  // ALL writes done → drop the 5-minute catalog count cache (bankService).
  invalidateExamBankCache();

  log.success("ExamBank ingest", {
    summary: "nigeria-post-utme",
    subjectsCrawled: reports.length,
    subjectsFailed: failures.length,
    pagesCrawled: reports.reduce((sum, report) => sum + report.pagesFetched, 0),
    pagesHitCap: reports.filter((report) => report.pagesCapped).length,
    accepted: reports.reduce((sum, report) => sum + report.accepted, 0),
    inserted: reports.reduce((sum, report) => sum + report.inserted, 0),
    rejections: reports.reduce((sum, report) => sum + Object.values(report.rejected).reduce((a, b) => a + b, 0), 0),
  });
}

// ─── CLI entry ─────────────────────────────────────────────────────────────

if (require.main === module) {
  main()
    .then(() => prisma.$disconnect())
    .catch(async (error) => {
      log.error("ExamBank ingest FAILED", error instanceof Error ? error.stack ?? error.message : error);
      await prisma.$disconnect().catch(() => undefined);
      process.exitCode = 1;
    });
}

export { SUBJECTS, main as runPostUtmeIngest };
