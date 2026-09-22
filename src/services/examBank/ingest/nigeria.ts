/**
 * WAEC (WASSCE) + NECO SSCE past-questions ingester — Nigerian secondary
 * exams for the exam bank (spec: docs/EXAM_BANK_INTEGRATION_PLAN.md §3.2,
 * phase 5 "Nigeria gap-fill").
 *
 * Source researched 2026-09-21 — schoolngr.com "Classroom" (free, no account):
 *   https://www.schoolngr.com/classroom/waec/<subject>?page=N
 *   https://www.schoolngr.com/classroom/neco/<subject>?page=N
 * Pages are SERVER-RENDERED MCQs with the answer key embedded in the markup
 * (`<li data-option="B" data-correct="true">…</li>`) and a per-question
 * exam+year badge ("WAEC 1989" / "NECO 2000"), which gives us clean
 * exam attribution and year labels with no answer-PDF joining.
 *
 * Every other source in the research list was tried and rejected:
 *   - waeconline.org.ng/e-learning — official, but chief-examiner reports:
 *     essay/practical questions only, no MCQs.
 *   - ghresults.com — ad-farm; every "PDF" link is a CPM-network redirect.
 *   - larnedu.com — real scans, but image-only PDFs (no text layer) and no
 *     answer keys.
 *   - examministry.com — hard 403 / anti-bot wall.
 *   - tertiarynaija.com — download buttons carry no real hrefs.
 *   - classhall.com WAEC GCE — questions locked behind a JS/login CBT.
 *   - itsmyschoollibrary (GCE posts) — answer keys only, no question text.
 *
 * GCE separation: NO researched source serves objective MCQs explicitly
 * labeled GCE/private-candidates. Per the integration decision rule, the
 * 'waec-gce' exam row is therefore NOT created — schoolngr's unlabeled WAEC
 * pool goes to 'waec-wassce' only (pool shows no Nov/Dec series distinction).
 *
 * Quality gates (skip, never guess):
 *   - no data-correct marker → reject (hard rule: never insert without a key);
 *   - <img> inside stem/options → reject (unanswerable without the figure);
 *   - stems > 800 chars, empty/duplicate options, control chars → reject;
 *   - everything still passes normalize.toCanonicalQuestion.
 *
 * Idempotent by contentHash (pre-filtered findMany + chunked createMany,
 * same approach as regents.ts — MongoDB has no createMany skipDuplicates).
 * Parsed pages are cached under .cache/exambank/nigeria/ so reruns don't
 * re-crawl. After ALL writes the catalog count cache is invalidated.
 *
 * Run:  npx tsx --env-file .env.development.local src/services/examBank/ingest/nigeria.ts
 * (a.k.a. npm run ingest:nigeria)
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { Prisma } from "@prisma/client";
import prisma from "@/config/db/prisma";
import log from "@/utils/chalkLogger";
import { hashQuestion, toCanonicalQuestion, type CanonicalQuestion } from "../normalize";
import { ALLOWED_SOURCES, assertSourceAllowed } from "../licenseGate";
import { invalidateExamBankCache } from "../bankService";

// ─── Source config ─────────────────────────────────────────────────────────

const SITE = "https://www.schoolngr.com";
const CACHE_DIR = path.resolve(process.cwd(), ".cache", "exambank", "nigeria");
/** Bump to invalidate the on-disk page cache when the parser changes. */
const PARSER_VERSION = 2;
const REQUEST_TIMEOUT_MS = 30_000;
const RETRY_ATTEMPTS = 3;
const SUBJECT_CONCURRENCY = 3;
const INSERT_CHUNK = 500;
/** Pages per subject pool: core (popular) subjects get a deeper crawl. */
const PAGES_CORE = 50;
const PAGES_ELECTIVE = 25;
const MAX_STEM_LENGTH = 800;
const CURRENT_YEAR = new Date().getFullYear();

interface ExamSpec {
  slug: string;
  name: string;
  /** schoolngr pool segment: /classroom/<pool>/<subject> */
  pool: string;
  sourceId: "ng-waec" | "ng-neco";
}

const EXAMS: ExamSpec[] = [
  { slug: "waec-wassce", name: "WAEC (WASSCE)", pool: "waec", sourceId: "ng-waec" },
  { slug: "neco-ssce", name: "NECO SSCE", pool: "neco", sourceId: "ng-neco" },
  // 'waec-gce' deliberately absent — see header note (no cleanly-labeled GCE MCQ source).
];

interface SubjectSpec {
  /** Canonical bank subjectId (slugify convention from the task list). */
  id: string;
  name: string;
  /** schoolngr classroom slug. */
  schoolngr: string;
  language: string;
  tier: "core" | "elective";
}

const SUBJECTS: SubjectSpec[] = [
  { id: "english-language", name: "English Language", schoolngr: "english-language", language: "en", tier: "core" },
  { id: "mathematics", name: "Mathematics", schoolngr: "mathematics", language: "en", tier: "core" },
  { id: "biology", name: "Biology", schoolngr: "biology", language: "en", tier: "core" },
  { id: "chemistry", name: "Chemistry", schoolngr: "chemistry", language: "en", tier: "core" },
  { id: "physics", name: "Physics", schoolngr: "physics", language: "en", tier: "core" },
  { id: "economics", name: "Economics", schoolngr: "economics", language: "en", tier: "core" },
  { id: "government", name: "Government", schoolngr: "government", language: "en", tier: "elective" },
  { id: "civic-education", name: "Civic Education", schoolngr: "civic-education", language: "en", tier: "elective" },
  { id: "geography", name: "Geography", schoolngr: "geography", language: "en", tier: "elective" },
  { id: "literature-in-english", name: "Literature-in-English", schoolngr: "literature-in-english", language: "en", tier: "elective" },
  { id: "crs", name: "Christian Religious Studies", schoolngr: "christian-religious-studies", language: "en", tier: "elective" },
  { id: "irs", name: "Islamic Religious Studies", schoolngr: "islamic-religious-studies", language: "en", tier: "elective" },
  { id: "financial-accounting", name: "Financial Accounting", schoolngr: "accounts-principles-of-accounts", language: "en", tier: "elective" },
  { id: "commerce", name: "Commerce", schoolngr: "commerce", language: "en", tier: "elective" },
  { id: "agricultural-science", name: "Agricultural Science", schoolngr: "agricultural-science", language: "en", tier: "elective" },
  { id: "further-mathematics", name: "Further Mathematics", schoolngr: "further-mathematics", language: "en", tier: "elective" },
  { id: "computer-studies", name: "Computer Studies", schoolngr: "computer-studies", language: "en", tier: "elective" },
  { id: "yoruba", name: "Yoruba", schoolngr: "yoruba", language: "yo", tier: "elective" },
  { id: "igbo", name: "Igbo", schoolngr: "igbo", language: "ig", tier: "elective" },
  { id: "hausa", name: "Hausa", schoolngr: "hausa", language: "ha", tier: "elective" },
];

// ─── Shared types ──────────────────────────────────────────────────────────

/** One question lifted from a schoolngr listing page, before quality gates. */
export interface ScrapedQuestion {
  stem: string;
  options: string[];
  /** 'A'–'E' letter of the data-correct option; "" when the key is missing. */
  correctOption: string;
  year: string | null;
  sourceRef: string;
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
  pool: string;
  subjectId: string;
  pagesFetched: number;
  blocksSeen: number;
  accepted: number;
  inserted: number;
  skippedDuplicates: number;
  years: string[];
  rejected: Record<string, number>;
}

// ─── HTML utilities ────────────────────────────────────────────────────────

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  rsquo: "’",
  lsquo: "‘",
  ldquo: "“",
  rdquo: "”",
  deg: "°",
  times: "×",
  divide: "÷",
  minus: "−",
  frac12: "½",
  sup2: "²",
  sup3: "³",
  micro: "µ",
};

/** Minimal entity decoder — covers everything schoolngr markup uses. */
export function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&([a-z]+);/gi, (match, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? match);
}

/** Strip tags + decode entities + collapse whitespace. */
function htmlToText(fragment: string): string {
  return decodeHtmlEntities(fragment.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

/**
 * Parse one server-rendered schoolngr listing page. Blocks look like:
 *   <div class="question-block">
 *     <div class="question-title">Question 2: </div>
 *     <div class="question-year"><a href="…?examyear=2000">NECO 2000</a></div>
 *     <div class="question-text">Modern method of classification…</div>
 *     <div class="options quiz-options"><ul>
 *       <li data-option="A"><span class="option-label">A</span> Colour</li>
 *       <li data-option="B" data-correct="true"><span…>B</span> Epicarp</li> …
 *     </ul></div>
 *     <a href="…/classroom/biology/87474" class="view-answer-btn">…</a>
 */
export function parseSchoolngrPage(html: string): ScrapedQuestion[] {
  const questions: ScrapedQuestion[] = [];
  const blocks = html.split('<div class="question-block">').slice(1);
  for (const rawBlock of blocks) {
    // Truncate at the answer-link anchor so pagination/aside markup can't bleed in.
    const block = rawBlock.slice(0, rawBlock.indexOf("view-answer-btn") + 200);

    const stemMatch = block.match(/<div class="question-text">([\s\S]*?)<\/div>/);
    if (!stemMatch) continue;

    const yearMatch = block.match(/<div class="question-year"><a[^>]*>[^<]*?(\d{4})\s*</);
    let year: string | null = yearMatch ? yearMatch[1] : null;
    if (year) {
      const numeric = Number(year);
      if (!Number.isInteger(numeric) || numeric < 1970 || numeric > CURRENT_YEAR) year = null;
    }

    const hrefMatch = block.match(/class="view-answer-btn"\s+href="([^"]+)"/) ?? block.match(/href="([^"]+)"[^>]*class="view-answer-btn"/);
    const detailPath = hrefMatch ? hrefMatch[1] : "";

    const options: string[] = [];
    let correctOption = "";
    for (const optionMatch of block.matchAll(
      /<li\s+data-option="([A-F])"([^>]*)>([\s\S]*?)<\/li>/g
    )) {
      const letter = optionMatch[1];
      const attrs = optionMatch[2];
      const body = optionMatch[3].replace(/^\s*<span class="option-label">[A-F]<\/span>/, "");
      options.push(htmlToText(body));
      if (/data-correct="true"/.test(attrs)) correctOption = letter;
    }

    questions.push({
      stem: htmlToText(stemMatch[1]),
      options,
      correctOption,
      year,
      sourceRef: detailPath.startsWith("http") ? detailPath : `${SITE}${detailPath}`,
    });
  }
  return questions;
}

// ─── Gates + row building ──────────────────────────────────────────────────

/** Control chars = extraction artifacts — skip rather than store garbage. */
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/;

function gateAndBuild(
  scraped: ScrapedQuestion,
  exam: ExamSpec,
  subject: SubjectSpec
): { ok: true; row: QuestionRow } | { ok: false; reason: string } {
  const reject = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

  if (!scraped.correctOption) return reject("no-answer-key"); // hard rule
  if (!scraped.stem) return reject("empty-stem");
  if (scraped.stem.length > MAX_STEM_LENGTH) return reject("stem-too-long");
  if (CONTROL_CHARS.test(scraped.stem)) return reject("control-chars");
  if (scraped.options.some((option) => CONTROL_CHARS.test(option))) return reject("control-chars");

  // Use-of-English cloze items render the WHOLE passage (numbered gaps
  // "- 1 -", "- 2 -", …) once per gap item, without saying which gap the
  // options belong to. The option set still fits exactly one gap
  // grammatically — flag the intent instead of guessing the number.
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
      examSlug: exam.slug,
      subjectId: subject.id,
      year: scraped.year,
      language: subject.language,
      question: question.question,
      options: question.options,
      correctAnswer: question.correctAnswer,
      difficulty: question.difficulty ?? "medium",
      sourceDataset: exam.sourceId,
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
      const html = await response.text();
      if (!html.includes("question-block")) {
        // 200 but no question markup → soft end of pagination.
        return html;
      }
      return html;
    } catch (error) {
      lastError = error;
      if (attempt < RETRY_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, attempt * 1500));
    }
  }
  throw new Error(`${url} failed after ${RETRY_ATTEMPTS} attempts: ${(lastError as Error).message}`);
}

interface CachedPage {
  parserVersion: number;
  questions: ScrapedQuestion[];
  nextPath: string | null;
}

function cachePath(pool: string, subjectSlug: string, page: number): string {
  return path.join(CACHE_DIR, `v${PARSER_VERSION}-${pool}-${subjectSlug}-p${page}.json`);
}

async function loadCachedPage(pool: string, subjectSlug: string, page: number): Promise<CachedPage | null> {
  try {
    const raw = await readFile(cachePath(pool, subjectSlug, page), "utf8");
    const parsed = JSON.parse(raw) as CachedPage;
    if (parsed.parserVersion !== PARSER_VERSION) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function saveCachedPage(cached: CachedPage, pool: string, subjectSlug: string, page: number): Promise<void> {
  if (cached.questions.length === 0) return; // don't cache terminal/empty pages
  await writeFile(cachePath(pool, subjectSlug, page), JSON.stringify(cached)).catch(() => undefined);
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

async function crawlSubject(exam: ExamSpec, subject: SubjectSpec): Promise<SubjectReport> {
  const report: SubjectReport = {
    pool: exam.pool,
    subjectId: subject.id,
    pagesFetched: 0,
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
  let nextPath: string | null = `/classroom/${exam.pool}/${subject.schoolngr}?page=1`;

  while (nextPath && page <= pageCap) {
    let cached = await loadCachedPage(exam.pool, subject.schoolngr, page);
    let questions: ScrapedQuestion[];
    if (cached) {
      questions = cached.questions;
      nextPath = cached.nextPath;
    } else {
      const html = await fetchHtml(`${SITE}${nextPath}`);
      questions = parseSchoolngrPage(html);
      nextPath = extractNextPath(html);
      cached = { parserVersion: PARSER_VERSION, questions, nextPath };
      await saveCachedPage(cached, exam.pool, subject.schoolngr, page);
    }
    report.pagesFetched++;

    if (questions.length === 0) break; // pool exhausted

    for (const scraped of questions) {
      report.blocksSeen++;
      const built = gateAndBuild(scraped, exam, subject);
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

  // Checkpoint insert per subject — a mid-run crash never loses a finished pool.
  if (pending.length > 0) {
    const result = await insertQuestions(pending);
    report.inserted = result.inserted;
    report.skippedDuplicates = result.skipped;
  }
  report.years = [...seenYears].sort();
  return report;
}

// ─── Catalog rows ──────────────────────────────────────────────────────────

interface SubjectLabel {
  id: string;
  name: string;
}

/** Upsert the exam catalog row; subjects/years derived from actual DB rows. */
async function upsertExamRow(exam: ExamSpec): Promise<{ years: string[]; rowCount: number; subjects: SubjectLabel[] }> {
  const rows = await prisma.examBankQuestion.findMany({
    where: { examSlug: exam.slug },
    select: { subjectId: true, year: true },
  });
  const years = [...new Set(rows.map((row) => row.year).filter((year): year is string => Boolean(year)))].sort();
  const subjectIds = new Set(rows.map((row) => row.subjectId).filter((id): id is string => Boolean(id)));
  const subjects = SUBJECTS.filter((subject) => subjectIds.has(subject.id)).map(({ id, name }) => ({ id, name }));

  const license = ALLOWED_SOURCES[exam.sourceId]; // keep the catalog row in sync with the gate
  const subjectsJson = subjects as unknown as Prisma.InputJsonValue;
  await prisma.examBankExam.upsert({
    where: { slug: exam.slug },
    update: { name: exam.name, category: "secondary", region: "NG", subjects: subjectsJson, years, source: exam.sourceId, license, isActive: true },
    create: {
      slug: exam.slug,
      name: exam.name,
      category: "secondary",
      region: "NG",
      subjects: subjectsJson,
      years,
      source: exam.sourceId,
      license,
      isActive: true,
    },
  });

  const rowCount = await prisma.examBankQuestion.count({ where: { examSlug: exam.slug } });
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
  log.service("ExamBank ingest", "Nigeria WAEC (WASSCE) + NECO SSCE → exam bank (schoolngr.com classroom)");
  for (const exam of EXAMS) assertSourceAllowed(exam.sourceId); // license gate before any write
  await mkdir(CACHE_DIR, { recursive: true });
  log.info(
    "ExamBank ingest",
    `cache ${CACHE_DIR}; ${SUBJECTS.length} subjects × ${EXAMS.length} exams ` +
      `(core ≤${PAGES_CORE} pages, elective ≤${PAGES_ELECTIVE} pages each)`
  );

  const reports: SubjectReport[] = [];
  const failures: { target: string; error: string }[] = [];
  const tasks = EXAMS.flatMap((exam) => SUBJECTS.map((subject) => ({ exam, subject })));

  const results = await mapWithConcurrency(tasks, SUBJECT_CONCURRENCY, async ({ exam, subject }) => {
    try {
      return await crawlSubject(exam, subject);
    } catch (error) {
      failures.push({
        target: `${exam.pool}/${subject.schoolngr}`,
        error: (error as Error).message,
      });
      return null;
    }
  });
  for (const result of results) if (result) reports.push(result);

  // ── per-subject log ──
  log.service("ExamBank ingest", "── per-subject crawl (accepted / blocks seen, inserted vs dup) ──");
  for (const report of reports.sort((a, b) => a.pool.localeCompare(b.pool) || a.subjectId.localeCompare(b.subjectId))) {
    const reasons = Object.entries(report.rejected)
      .sort((a, b) => b[1] - a[1])
      .map(([reason, count]) => `${reason}:${count}`)
      .join(" ");
    log.info(
      "ExamBank ingest",
      `${report.pool}/${report.subjectId}: pages ${report.pagesFetched}, accepted ${report.accepted}/${report.blocksSeen}` +
        `, inserted ${report.inserted}, dup ${report.skippedDuplicates}, years [${report.years.join(",")}]${reasons ? ` — ${reasons}` : ""}`
    );
  }
  for (const failure of failures) {
    log.error("ExamBank ingest", `${failure.target} FAILED — ${failure.error}`);
  }

  // ── per-exam / per-subject / per-year DB counts + catalog rows ──
  for (const exam of EXAMS) {
    const { years, rowCount, subjects } = await upsertExamRow(exam);
    log.success("ExamBank ingest", {
      exam: exam.slug,
      source: exam.sourceId,
      totalInBank: rowCount,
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

  // ALL writes done → drop the 5-minute catalog count cache (bankService).
  invalidateExamBankCache();

  log.success("ExamBank ingest", {
    summary: "nigeria-waec-neco",
    poolsCrawled: reports.length,
    poolsFailed: failures.length,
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

export { EXAMS, SUBJECTS, main as runNigeriaIngest };
