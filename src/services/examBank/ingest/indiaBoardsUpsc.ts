/**
 * UPSC Civil Services (Prelims) MCQ ingester — the UPSC half of
 * ingest/indiaBoards.ts (spec: docs/EXAM_BANK_INTEGRATION_PLAN.md, market
 * "in-upsc" / license "official-pyq"). Exam: 'upsc-prelims', subjects
 * 'general-studies' (GS Paper I) + 'csat' (GS Paper II).
 *
 * The official upsc.gov.in question papers and answer keys are image scans
 * (1-bit TIFF, no text layer — only GS-1 2013 + GS-1 2023 papers carry a
 * text layer), so OCR-free ingestion uses two independent digitized
 * mirrors, and every question must be CONFIRMED BY BOTH before it lands:
 *
 *   1. utilinlabs/preploop (GitHub) — full structured papers:
 *      static/upsc/prelims-gs1/<y>.json (2011-2026, 100 Qs/year) and
 *      static/upsc/prelims-csat/<y>.json (2013-2026, 80 Qs/year) with
 *      options + correctAnswers.
 *   2. kaditya125/scholarly (GitHub) — Set-A answer keys 2011-2025:
 *      backend-firestore/scripts/pyq/official/keys/upsc_cse_<y>_gs1.json.
 *      The 2024 file is a hand transcription of the official
 *      upsc.gov.in key PDF (sha256-pinned in that repo); earlier years are
 *      multi-source corroborated Set-A keys.
 *   3. VirendraAppa/upsc-csat-qbank (GitHub) — CSAT PYQ markdown
 *      (chapter-wise, 2013-2025) with "(year, Qno)" labels + answers —
 *      the second CSAT mirror (matched by question TEXT because sets
 *      shuffle option order across booklets).
 *
 * Verification rules (task hard rule: keys are official or cross-verified
 * from 2 mirrors — never guessed):
 *   - GS1: insert only when preploop.correctAnswers == scholarly key for
 *     that question number (both mirrors agree). 2024 additionally rides
 *     the officially-transcribed scholarly key; 3 dropped-by-UPSC items
 *     surface as disagreements and are skipped.
 *   - GS1 2013 + 2023: the stem must also appear in the OFFICIAL paper
 *     text (Drive mirrors of the upsc.gov.in PDFs, the two years whose
 *     PDFs have text layers) — this screens preploop's 2013 file, which
 *     has a handful of stems spliced in from the CSAT paper.
 *   - CSAT: insert only when the qbank markdown carries the same stem and
 *     its answer matches by letter OR by normalized answer text (option
 *     order differs across booklet series).
 *
 * 2026 papers exist in preploop but have no second key source (UPSC
 * publishes final keys ~1 year later) → not ingested.
 *
 * Run:  npm run ingest:india-boards (indiaBoards.ts orchestrates).
 */

import log from "@/utils/chalkLogger";
import type { RawQuestion, SourceReport } from "./indiaBoardsCbse";
import { extractPdfText, fetchDrivePdfCached, fetchRawCached } from "./indiaBoardsPdf";

// ─── Source config ─────────────────────────────────────────────────────────

const EXAM_SLUG = "upsc-prelims";
const PREPLOOP_BASE = "https://raw.githubusercontent.com/utilinlabs/preploop/HEAD/static/upsc";
const SCHOLARLY_KEY_BASE =
  "https://raw.githubusercontent.com/kaditya125/scholarly/HEAD/backend-firestore/scripts/pyq/official/keys";
const CSAT_QBANK_BASE = "https://raw.githubusercontent.com/VirendraAppa/upsc-csat-qbank/HEAD";

const GS1_YEARS = ["2011", "2012", "2013", "2014", "2015", "2016", "2017", "2018", "2019", "2020", "2021", "2022", "2023", "2024", "2025"];
const CSAT_YEARS = ["2013", "2014", "2015", "2016", "2017", "2018", "2019", "2020", "2021", "2022", "2023", "2024", "2025"];

const CSAT_QBANK_CHAPTERS = [
  "01-number-system",
  "02-percentage",
  "03-ratio-proportion",
  "04-linear-quations",
  "05-time-speed-distance",
  "06-set-theory",
  "07-permutation-combination",
  "08-mensuration",
  "09-time-work-mixture",
  "10-inequalities",
];

/** Official upsc.gov.in GS-1 papers with a text layer (educationprovince Drive mirrors). */
const OFFICIAL_TEXT_PAPERS: Record<string, string> = {
  "2013": "1C9pZALKOHXlMLgb43drQz_ILS6AtwdKq",
  "2023": "1E_bSHt29kY43ZoTGWohbffhBkEx1dx-x",
};

// ─── Preploop paper shape ──────────────────────────────────────────────────

interface PreploopOption {
  id: string;
  text: string;
}

interface PreploopQuestion {
  id: string;
  question: string;
  options: PreploopOption[];
  correctAnswers: string[];
}

interface PreploopPaper {
  metadata?: { totalQuestions?: number; year?: number };
  questions: PreploopQuestion[];
}

interface ScholarlyKey {
  answers?: Record<string, string>;
}

function loadPaper(paper: unknown): PreploopPaper | null {
  if (typeof paper !== "object" || paper === null) return null;
  const candidate = paper as PreploopPaper;
  return Array.isArray(candidate.questions) ? candidate : null;
}

// ─── Stem normalization + official-text screen ─────────────────────────────

/** Collapse to alphanumerics for stem identity across mirrors. */
function stemKey(stem: string): string {
  return stem.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 80);
}

/**
 * Official-paper screen: the stem's first 6 significant words must appear
 * in sequence in the official PDF text (tolerant of extraction spacing).
 */
function buildOfficialScreen(officialText: string): (stem: string) => boolean {
  const normalized = officialText.toLowerCase().replace(/[^a-z0-9]+/g, " ");
  return (stem: string) => {
    const words = stem.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(/\s+/).slice(0, 6);
    if (words.length === 0) return false;
    const probe = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s*");
    return new RegExp(probe).test(normalized);
  };
}

async function fetchOfficialScreen(year: string): Promise<((stem: string) => boolean) | null> {
  const driveId = OFFICIAL_TEXT_PAPERS[year];
  if (!driveId) return null;
  try {
    const buffer = await fetchDrivePdfCached(driveId, `indiaBoards-upsc-gs1-${year}-official.pdf`);
    const text = await extractPdfText(buffer);
    return buildOfficialScreen(text);
  } catch (error) {
    log.warn(
      "ExamBank ingest",
      `UPSC official ${year} paper unavailable (${(error as Error).message}) — proceeding without official stem screen`
    );
    return null;
  }
}

// ─── CSAT qbank mirror ─────────────────────────────────────────────────────

interface QbankEntry {
  stemKey: string;
  answerLetter: string;
  answerTextKey: string;
}

const QBLOCK = /###\s*Q\d+\s*\((\d{4}),\s*Q\d+\)\s*\n([\s\S]*?)\*\*Answer:\*\*\s*\(([a-d])/g;
const QOPT = /-\s*\(([a-d])\)\s*(.*)/g;

/** Parse the 10 chapter markdowns into a year → stem → answer index. */
async function loadCsatQbank(): Promise<Map<string, Map<string, QbankEntry>>> {
  const byYear = new Map<string, Map<string, QbankEntry>>();
  for (const chapter of CSAT_QBANK_CHAPTERS) {
    let md: string;
    try {
      md = await fetchRawCached(`${CSAT_QBANK_BASE}/${chapter}/questions.md`, `indiaBoards-csat-qbank-${chapter}.md`);
    } catch (error) {
      log.warn("ExamBank ingest", `CSAT qbank ${chapter} FAILED — ${(error as Error).message}`);
      continue;
    }
    for (const match of md.matchAll(QBLOCK)) {
      const year = match[1];
      const body = match[2];
      const answerLetter = match[3].toUpperCase();
      const stem = body.split(/-\s*\(a\)/)[0].trim();
      let answerText = "";
      for (const opt of body.matchAll(QOPT)) {
        if (opt[1].toUpperCase() === answerLetter) answerText = opt[2];
      }
      const yearMap = byYear.get(year) ?? new Map<string, QbankEntry>();
      yearMap.set(stemKey(stem), {
        stemKey: stemKey(stem),
        answerLetter,
        answerTextKey: answerText.toLowerCase().replace(/[^a-z0-9]/g, ""),
      });
      byYear.set(year, yearMap);
    }
  }
  return byYear;
}

// ─── Ingest drivers ─────────────────────────────────────────────────────────

function newReport(source: string): SourceReport {
  return { source, papersSeen: 0, questionsSeen: 0, accepted: 0, rejected: {} };
}

function bump(report: SourceReport, reason: string): void {
  report.rejected[reason] = (report.rejected[reason] ?? 0) + 1;
}

async function ingestGs1(): Promise<{ rows: RawQuestion[]; reports: SourceReport[]; failures: { source: string; error: string }[] }> {
  const rows: RawQuestion[] = [];
  const reports: SourceReport[] = [];
  const failures: { source: string; error: string }[] = [];

  for (const year of GS1_YEARS) {
    const report = newReport(`upsc-gs1-${year}`);
    reports.push(report);
    report.papersSeen = 1;
    try {
      const paper = loadPaper(
        JSON.parse(
          await fetchRawCached(`${PREPLOOP_BASE}/prelims-gs1/${year}.json`, `indiaBoards-upsc-gs1-${year}.json`)
        ) as unknown
      );
      const scholarly = JSON.parse(
        await fetchRawCached(`${SCHOLARLY_KEY_BASE}/upsc_cse_${year}_gs1.json`, `indiaBoards-upsc-key-gs1-${year}.json`)
      ) as ScholarlyKey;
      if (!paper || !scholarly.answers) throw new Error("paper or key shape unexpected");

      const officialScreen = await fetchOfficialScreen(year);
      const keys = scholarly.answers;

      for (let i = 0; i < paper.questions.length; i++) {
        const q = paper.questions[i];
        report.questionsSeen += 1;
        const number = i + 1;
        const preploopKey = (q.correctAnswers ?? []).join("").toUpperCase();
        if (!/^[A-D]$/.test(preploopKey) || (q.correctAnswers ?? []).length !== 1) {
          bump(report, "preploop-unkeyed");
          continue;
        }
        const scholarlyKey = keys[String(number)] ?? "";
        if (preploopKey !== scholarlyKey) {
          bump(report, "mirror-key-disagreement");
          continue;
        }
        if (officialScreen && !officialScreen(q.question)) {
          bump(report, "official-stem-miss");
          continue;
        }
        report.accepted += 1;
        rows.push({
          examSlug: EXAM_SLUG,
          subjectId: "general-studies",
          year,
          language: "en",
          stem: q.question,
          options: q.options.map((o) => o.text),
          answerLetter: preploopKey,
          sourceRef: `upsc-gs1-${year}#q${number}`,
          maxStemLength: 2500,
          reportSource: report.source,
        });
      }
      log.info(
        "ExamBank ingest",
        `upsc-gs1-${year}: ${report.questionsSeen} seen, ${report.accepted} dual-mirror verified${officialScreen ? " (+official stem screen)" : ""}`
      );
    } catch (error) {
      failures.push({ source: `upsc-gs1-${year}`, error: (error as Error).message });
      log.error("ExamBank ingest", `upsc-gs1-${year} FAILED — ${(error as Error).message}`);
    }
  }
  return { rows, reports, failures };
}

async function ingestCsat(): Promise<{ rows: RawQuestion[]; reports: SourceReport[]; failures: { source: string; error: string }[] }> {
  const rows: RawQuestion[] = [];
  const reports: SourceReport[] = [];
  const failures: { source: string; error: string }[] = [];
  const qbank = await loadCsatQbank();

  for (const year of CSAT_YEARS) {
    const report = newReport(`upsc-csat-${year}`);
    reports.push(report);
    report.papersSeen = 1;
    try {
      const paper = loadPaper(
        JSON.parse(
          await fetchRawCached(`${PREPLOOP_BASE}/prelims-csat/${year}.json`, `indiaBoards-upsc-csat-${year}.json`)
        ) as unknown
      );
      if (!paper) throw new Error("paper shape unexpected");
      const mirror = qbank.get(year);

      for (let i = 0; i < paper.questions.length; i++) {
        const q = paper.questions[i];
        report.questionsSeen += 1;
        const number = i + 1;
        const preploopKey = (q.correctAnswers ?? []).join("").toUpperCase();
        if (!/^[A-D]$/.test(preploopKey) || (q.correctAnswers ?? []).length !== 1) {
          bump(report, "preploop-unkeyed");
          continue;
        }
        const entry = mirror?.get(stemKey(q.question));
        if (!entry) {
          bump(report, "no-second-mirror");
          continue;
        }
        const keyedText = (q.options.find((o) => o.id.toUpperCase() === preploopKey)?.text ?? "")
          .toLowerCase()
          .replace(/[^a-z0-9]/g, "");
        const agrees = entry.answerLetter === preploopKey || keyedText === entry.answerTextKey;
        if (!agrees) {
          bump(report, "mirror-key-disagreement");
          continue;
        }
        report.accepted += 1;
        rows.push({
          examSlug: EXAM_SLUG,
          subjectId: "csat",
          year,
          language: "en",
          stem: q.question,
          options: q.options.map((o) => o.text),
          answerLetter: preploopKey,
          sourceRef: `upsc-csat-${year}#q${number}`,
          // CSAT comprehension passages are folded into the digitized stems.
          maxStemLength: 4000,
          reportSource: report.source,
        });
      }
      log.info("ExamBank ingest", `upsc-csat-${year}: ${report.questionsSeen} seen, ${report.accepted} dual-mirror verified`);
    } catch (error) {
      failures.push({ source: `upsc-csat-${year}`, error: (error as Error).message });
      log.error("ExamBank ingest", `upsc-csat-${year} FAILED — ${(error as Error).message}`);
    }
  }
  return { rows, reports, failures };
}

export async function ingestUpsc(): Promise<{ rows: RawQuestion[]; reports: SourceReport[]; failures: { source: string; error: string }[] }> {
  const gs1 = await ingestGs1();
  const csat = await ingestCsat();
  return {
    rows: [...gs1.rows, ...csat.rows],
    reports: [...gs1.reports, ...csat.reports],
    failures: [...gs1.failures, ...csat.failures],
  };
}
