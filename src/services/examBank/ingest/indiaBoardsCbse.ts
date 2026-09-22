/**
 * CBSE Class 10 + 12 board MCQ ingester — the CBSE half of
 * ingest/indiaBoards.ts (spec: docs/EXAM_BANK_INTEGRATION_PLAN.md, market
 * "in-cbse" / license "official-pyq").
 *
 * Source (researched 2026-09-21): cbseacademic.nic.in official SAMPLE
 * QUESTION PAPERS + MARKING SCHEMES, 8 academic sessions (2018-19 →
 * 2025-26 = board years 2019 → 2026), per subject:
 *
 *   https://cbseacademic.nic.in/SQP_CLASSX_<session>.html   (index pages)
 *   https://cbseacademic.nic.in/web_material/SQP/ClassX_<session>/<Subject>-SQP.pdf
 *   .../<Subject>-MS.pdf  (marking scheme = the official answer key)
 *
 * The SQP carries the question text (Section A is MCQ + assertion/reason;
 * later sections are short/long answer = THEORY, deliberately skipped with
 * counts). The MS keys MCQs as "<n> <letter>. <official explanation>" rows;
 * keys join to questions by question number inside one SQP/MS pair.
 *
 * Key-safety rules (never guess an answer):
 *   - a question is inserted ONLY if its MS row parses a letter AND that
 *     row sits in the MS's consecutive MCQ run (numbers 1,2,3,… from the
 *     first row; the run breaks at the first gap) — this keeps theory
 *     answers whose first sub-part starts "14 A. …" out of the key map;
 *   - a run row is also discarded when the NEXT MS line is a bare sub-part
 *     marker ("B. …"), another theory-answer signature;
 *   - assertion/reason boilerplate option sets printed ONCE between two
 *     questions are attached only when preceded by a "select the
 *     appropriate option given below" preamble, max 3 questions.
 *
 * Actual PYQ booklets on cbse.gov.in are image scans (no text layer) —
 * not machine-readable without OCR, so the official SQPs (explicitly
 * MCQ-heavy, keyed by the official MS) are the CBSE corpus here.
 *
 * Layout quirks the parser tolerates: option markers "A." / "(a)" / "a)",
 * marks column lines ("1"/"2") closing a question, "OR" internal choices,
 * page markers, bilingual _hi duplicates (skipped at download), visually
 * impaired variants (VIC, skipped), Term-1/Term-2 files of 2021-22
 * (ingested with their own year+term label).
 */

import path from "node:path";
import log from "@/utils/chalkLogger";
import { extractPdfTextRobust, fetchRawCached } from "./indiaBoardsPdf";

// ─── Source config ─────────────────────────────────────────────────────────

/** One parsed MCQ before quality gates (consumed by indiaBoards.ts). */
export interface RawQuestion {
  examSlug: string;
  subjectId: string;
  year: string;
  language: string;
  stem: string;
  options: string[];
  /** 'A'–'D' letter of the keyed option. */
  answerLetter: string;
  explanation?: string;
  sourceRef: string;
  maxStemLength: number;
  /** SourceReport.source this row belongs to (gate rejections are logged there). */
  reportSource: string;
}

export interface SourceReport {
  source: string;
  papersSeen: number;
  questionsSeen: number;
  accepted: number;
  rejected: Record<string, number>;
}

interface ClassSpec {
  examSlug: string;
  klass: "X" | "XII";
  /** normalized file stem → canonical subjectId */
  subjects: Record<string, string>;
}

const CLASS_SPECS: ClassSpec[] = [
  {
    examSlug: "cbse-class-10",
    klass: "X",
    subjects: {
      mathsstandard: "mathematics",
      mathematicsstandard: "mathematics",
      mathematics: "mathematics",
      maths: "mathematics",
      science: "science",
      socialscience: "social-science",
      ss: "social-science",
      sst: "social-science",
      englishcomm: "english",
      englishl: "english",
      englishll: "english",
      englishlanglit: "english",
      english: "english",
    },
  },
  {
    examSlug: "cbse-class-12",
    klass: "XII",
    subjects: {
      maths: "mathematics",
      mathematics: "mathematics",
      math: "mathematics",
      physics: "physics",
      chemistry: "chemistry",
      biology: "biology",
      accountancy: "accountancy",
      businessstudies: "business-studies",
      bst: "business-studies",
      economics: "economics",
    },
  },
];

/** Academic sessions with a live SQP index page (index-URL suffix). */
const SESSIONS = [
  "2025-26",
  "2024-25",
  "2023-24",
  "2022-23",
  "2021-22",
  "2020-21",
  "2019_20",
  "2018_19",
] as const;

/** Board-exam year of an academic session: 2025-26 → 2026, 2019_20 → 2020. */
function sessionYear(session: string): string {
  const match = session.match(/^(\d{4})[-_](\d{2,4})$/);
  if (!match) return session;
  const [, start, end] = match;
  return end.length === 2 ? `${start.slice(0, 2)}${end}` : end;
}

interface PaperFile {
  url: string;
  file: string;
  examSlug: string;
  subjectId: string;
  year: string;
  term: "" | "-term1" | "-term2";
  kind: "SQP" | "MS";
}

/** Strip noise + normalize a PDF file stem for subject matching. */
function matchSubject(stem: string, spec: ClassSpec): string | undefined {
  const norm = stem.toLowerCase().replace(/[^a-z]/g, "");
  const stripped = norm.replace(/^(xii|x)/, "").replace(/(19|20)\d\d$/, "");
  return spec.subjects[stripped] ?? spec.subjects[norm];
}

/** Enumerate SQP+MS PDFs for every class × session from the index pages. */
async function listPaperFiles(): Promise<PaperFile[]> {
  const files: PaperFile[] = [];
  for (const spec of CLASS_SPECS) {
    for (const session of SESSIONS) {
      const indexName = `indiaBoards-sq-${spec.klass}-${session}.html`;
      let html: string;
      try {
        html = await fetchRawCached(
          `https://cbseacademic.nic.in/SQP_CLASS${spec.klass}_${session}.html`,
          indexName
        );
      } catch (error) {
        log.warn("ExamBank ingest", `CBSE index ${spec.klass} ${session} FAILED — ${(error as Error).message}`);
        continue;
      }
      const year = sessionYear(session);
      const hrefs = [...html.matchAll(/href="([^"]+\.pdf)"/gi)].map((m) => m[1]);
      for (const href of hrefs) {
        if (/_hi/i.test(href) || /hindi/i.test(href) || href.includes("VIC")) continue;
        const base = path.basename(href).replace(/\.pdf$/i, "");
        const kind: "SQP" | "MS" | undefined = /[-_ ]MS/.test(base)
          ? "MS"
          : /[-_ ]?SQP/.test(base)
            ? "SQP"
            : undefined;
        if (!kind) continue;
        const stem = base.split(/[-_ ]?(?:MS|SQP)/)[0];
        const subjectId = matchSubject(stem, spec);
        if (!subjectId) continue;
        const term = /Term2/i.test(base) ? "-term2" : /Term1/i.test(base) ? "-term1" : "";
        files.push({
          url: `https://cbseacademic.nic.in/${href.replace(/^\/+/, "")}`,
          file: `indiaBoards-cbse${spec.klass === "X" ? 10 : 12}-${subjectId}-${year}${term}-${kind}.pdf`,
          examSlug: spec.examSlug,
          subjectId,
          year,
          term,
          kind,
        });
      }
    }
  }
  return files;
}

// ─── SQP MCQ parsing ───────────────────────────────────────────────────────

interface McqBlock {
  number: number;
  stem: string;
  options: string[];
  sharedOptions: boolean;
}

const SQP_NOISE = [
  /^--\s*\d+\s+of\s+\d+\s*--$/,
  /^page \d+/i,
  /^sample question paper/i,
  /^class\s*[–—-]?\s*(x|xii)\b/i,
  /^code no/i,
  /^max\.?\s*marks/i,
  /^time allowed/i,
  /^general instructions/i,
  /^\*?please note/i,
  /^section\s+[a-e]\b/i,
  /^marks\s*$/i,
  /^-+$/,
  /^for visually impaired students/i,
  /^attempt either option/i,
];

function isNoise(line: string): boolean {
  return SQP_NOISE.some((re) => re.test(line));
}

/** Question start: optional "Q." prefix + number + stem-like remainder ("1 Select…", "Q1.Which…"). */
const QUESTION_START = /^(?:Q\.?\s*)?(\d{1,3})[.:)]?\s*(.*)$/;

/** Option markers: "A." / "(a)" / "a)" / "A:" / "(i)"–"(iv)" — positional, strict order enforced in flow. */
const OPTION_MARKER = /(?:^|\s)(?:\(([A-Da-d])\)|([A-Da-d])[).:]|\((i{1,3}|iv|vi{0,3})\))\s*/g;

const ROMAN_INDEX: Record<string, number> = { i: 0, ii: 1, iii: 2, iv: 3, v: 4, vi: 5, iiv: 6, iiiv: 7 };

function markerIndex(match: RegExpMatchArray): number {
  const letter = match[1] ?? match[2];
  if (letter) return letter.toUpperCase().charCodeAt(0) - "A".charCodeAt(0);
  return ROMAN_INDEX[(match[3] ?? "").toLowerCase()] ?? -1;
}

const PREAMBLE_FOR_SHARED =
  /select(?:ing)?\s+the\s+(?:appropriate|correct)|option[s]?\s+given\s+below|choose\s+the\s+correct|given\s+below\s*:?\s*$/i;

/**
 * Streaming MCQ parser over one SQP's extracted text. Numbers must be unique
 * per paper (not strictly sequential — case blocks sometimes renumber);
 * option letters must run in strict order. Lines that are neither question
 * numbers nor options accumulate as pending context (passages, shared
 * instruction text) and prepend to the next stem.
 */
export function parseSqpMcqs(lines: string[]): {
  mcqs: McqBlock[];
  theorySeen: number;
} {
  const mcqs: McqBlock[] = [];
  const seen = new Set<number>();
  let current: { number: number; stemLines: string[]; options: { letter: string; text: string }[] } | null =
    null;
  let pending: string[] = [];
  let sharedOptions: { options: string[]; usedBy: number } | null = null;
  let sharedCandidate: { options: { letter: string; text: string }[]; preamble: string[] } | null = null;
  let theorySeen = 0;
  let started = false;

  const close = (): void => {
    if (!current) return;
    const stem = current.stemLines.join(" ").replace(/\s+/g, " ").trim();
    if (current.options.length >= 3) {
      mcqs.push({
        number: current.number,
        stem,
        options: current.options.map((o) => o.text.replace(/\s+/g, " ").trim()),
        sharedOptions: false,
      });
    } else if (current.options.length === 0 && sharedOptions && sharedOptions.usedBy < 2) {
      sharedOptions.usedBy += 1;
      mcqs.push({ number: current.number, stem, options: sharedOptions.options, sharedOptions: true });
    } else {
      theorySeen += 1;
    }
    current = null;
  };

  for (const raw of lines) {
    const line = raw.replace(/\s+$/, "").trimEnd();
    if (!line || isNoise(line.trim())) continue;
    const trimmed = line.trim();

    // Bare number line = marks column → closes the current question.
    if (/^\d{1,3}$/.test(trimmed)) {
      if (current && current.options.length > 0) close();
      continue;
    }

    const start = trimmed.match(QUESTION_START);
    const rest = start?.[2] ?? "";
    const first = rest[0];
    const stemLike = rest === "" || /[A-Za-z"'“‘’([]/.test(first);
    if (start && stemLike) {
      const n = Number(start[1]);
      if (n >= 1 && n <= 60 && !seen.has(n)) {
        seen.add(n);
        close();
        current = { number: n, stemLines: [...pending, rest.trim()], options: [] };
        pending = [];
        sharedCandidate = null;
        started = true;
        continue;
      }
    }

    // Instructions/headers before the first question never reach a stem.
    if (!started) continue;

    // Option markers on this line (several may share a line).
    OPTION_MARKER.lastIndex = 0;
    const markers: { index: number; start: number; end: number }[] = [];
    for (const match of trimmed.matchAll(OPTION_MARKER)) {
      const idx = markerIndex(match as unknown as RegExpMatchArray);
      if (idx >= 0) {
        markers.push({ index: idx, start: match.index ?? 0, end: (match.index ?? 0) + match[0].length });
      }
    }

    if (markers.length > 0 && current && current.options.length > 0) {
      // Continuation option markers inside an open option list.
      let cursor = 0;
      let consumed = false;
      for (const marker of markers) {
        if (marker.index !== current.options.length) continue;
        const before = trimmed.slice(cursor, marker.start).trim();
        const last = current.options[current.options.length - 1];
        if (before && last.text.length < 300) last.text = `${last.text} ${before}`.trim();
        current.options.push({
          letter: String.fromCharCode("A".charCodeAt(0) + marker.index),
          text: trimmed.slice(marker.end).trim(),
        });
        cursor = marker.end;
        consumed = true;
      }
      if (consumed) continue;
    }

    if (markers.length > 0 && !current) {
      // Standalone options (assertion/reason boilerplate) — collect; only
      // kept when a preamble line blessed them.
      if (markers[0].index === (sharedCandidate?.options.length ?? 0) && markers.length === 1) {
        sharedCandidate ??= { options: [], preamble: pending.slice(-3) };
        sharedCandidate.options.push({
          letter: String.fromCharCode("A".charCodeAt(0) + markers[0].index),
          text: trimmed.slice(markers[0].end).trim(),
        });
        if (sharedCandidate.options.length === 4) {
          const blessed = sharedCandidate.preamble.some((p) => PREAMBLE_FOR_SHARED.test(p));
          if (blessed) sharedOptions = { options: sharedCandidate.options.map((o) => o.text), usedBy: 0 };
          sharedCandidate = null;
        }
        continue;
      }
    }

    if (markers.length > 0 && current && current.options.length === 0 && markers[0].index === 0) {
      // First option line of the current question.
      pending.push(trimmed.slice(0, markers[0].start).trim());
      current.options.push({
        letter: "A",
        text: trimmed.slice(markers[0].end).trim(),
      });
      for (const marker of markers.slice(1)) {
        if (marker.index !== current.options.length) break;
        current.options.push({
          letter: String.fromCharCode("A".charCodeAt(0) + marker.index),
          text: trimmed.slice(marker.end).trim(),
        });
      }
      sharedCandidate = null;
      continue;
    }

    // Plain line.
    if (current) {
      const last = current.options[current.options.length - 1];
      if (current.options.length > 0 && last && /^[a-z0-9([."'‘“]/.test(trimmed) && last.text.length < 300) {
        last.text = `${last.text} ${trimmed}`.trim();
      } else if (current.options.length > 0) {
        pending.push(trimmed);
      } else {
        current.stemLines.push(trimmed);
      }
    } else {
      pending.push(trimmed);
    }
  }
  close();
  return { mcqs, theorySeen };
}

// ─── Marking-scheme key parsing ────────────────────────────────────────────

export interface MsKeyEntry {
  letter: string;
  explanation: string;
}

/**
 * Delimited key pairs: "1 C. Cuscuta…", "1 (B)", "Q.1 (b)", "1.(d)N-N is…",
 * Term-1 table lines carrying several pairs ("1 (B) 19 (D) 37 (A)"), and the
 * "1 Answer: a. …" / "10 Solution : A. …" variants of 2020-21.
 */
const MS_KEY_PAIR = /(?:Q\.?\s*)?(\d{1,3})\s*[.):]?\s*(?:Answer|Ans|Solution)?\s*[:.]?\s*[([]?([A-Da-d])[).\]]/g;

/**
 * Bare whole-line keys of the 2018-19 MS layout: "4. B 1" (number + single
 * letter + optional marks, nothing else). Theory answers never reduce to
 * this shape, so no contiguity requirement is needed for these.
 */
const MS_KEY_BARE = /^(\d{1,3})[.):]?\s+([A-D])\s*(?:\d{1,2})?$/;

/**
 * Loose lowercase keys of the Term-1 maths table: "1 d sin(π/3 …)" — a
 * LOWERCASE single letter followed by more text. Restricting to lowercase
 * keeps capitalized theory prose ("1 A person can…") out.
 */
const MS_KEY_LOOSE = /^(\d{1,3})[.):]?\s+([a-d])\s+[^A-Z]/;

/** Roman-numeral keys of the Term-1 physics MS: "Ans. 1 (iii)". */
const MS_KEY_ROMAN = /Ans\.?\s*(\d{1,3})?\s*\(?\s*(i{1,3}|iv)\s*\)?/gi;

const ROMAN_LETTER: Record<string, string> = { i: "A", ii: "B", iii: "C", iv: "D" };

/**
 * Parse an MS text into { number → key }. Acceptance paths:
 *
 *   1. Delimited pairs — kept only inside the run 1,2,3,… from the first
 *      row, tolerating gaps of ≤3 missing numbers (dropped/deleted
 *      questions), and a pair is dropped when the NEXT line is a bare
 *      sub-part marker ("B. …") — both exclude theory answers whose first
 *      sub-part starts "14 A. RY, Ry, … / B. The…".
 *   2. Bare "4. B 1" rows (2018-19 layout, MCQ keys interspersed with
 *      theory answers) — accepted standalone.
 *   3. Loose lowercase rows (Term-1 maths table) — accepted standalone.
 *   4. Roman "Ans. n (iii)" rows (Term-1 physics) — accepted standalone.
 */
export function parseMsKeys(lines: string[]): Map<number, MsKeyEntry> {
  const delimited = new Map<number, MsKeyEntry>();
  const flagged = new Set<number>();
  const standalone = new Map<number, MsKeyEntry>();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || /^--\s*\d+\s+of\s+\d+\s*--$/.test(line)) continue;
    const next = (lines[i + 1] ?? "").trim();
    const nextIsSubpart = /^[A-E][.:)]\s/.test(next);

    const bareMatch = line.match(MS_KEY_BARE);
    if (bareMatch) {
      standalone.set(Number(bareMatch[1]), { letter: bareMatch[2], explanation: "" });
      continue;
    }
    const looseMatch = line.match(MS_KEY_LOOSE);
    if (looseMatch) {
      standalone.set(Number(looseMatch[1]), { letter: looseMatch[2].toUpperCase(), explanation: "" });
      continue;
    }

    MS_KEY_PAIR.lastIndex = 0;
    const matches = [...line.matchAll(MS_KEY_PAIR)];
    if (matches.length > 0) {
      const first = matches[0];
      const after = line.slice((first.index ?? 0) + first[0].length).replace(/\s+\d{1,2}\s*$/, "").trim();
      for (const match of matches) {
        delimited.set(Number(match[1]), { letter: match[2].toUpperCase(), explanation: "" });
        if (nextIsSubpart) flagged.add(Number(match[1]));
      }
      if (after) {
        const firstEntry = delimited.get(Number(first[1]));
        if (firstEntry) firstEntry.explanation = after.slice(0, 600);
      }
      continue;
    }

    MS_KEY_ROMAN.lastIndex = 0;
    for (const match of line.matchAll(MS_KEY_ROMAN)) {
      const number = Number(match[1] ?? 0);
      const letter = ROMAN_LETTER[(match[2] ?? "").toLowerCase()];
      if (number > 0 && letter) standalone.set(number, { letter, explanation: "" });
    }
  }

  const key = new Map<number, MsKeyEntry>();
  for (let n = 1, misses = 0; ; n++) {
    if (delimited.has(n)) {
      misses = 0;
      if (!flagged.has(n)) key.set(n, delimited.get(n) as MsKeyEntry);
    } else if (++misses > 3) {
      break;
    }
  }
  for (const [n, entry] of standalone) if (!key.has(n)) key.set(n, entry);
  return key;
}

// ─── Ingest driver ─────────────────────────────────────────────────────────

export async function ingestCbse(): Promise<{ rows: RawQuestion[]; reports: SourceReport[]; failures: { source: string; error: string }[] }> {
  const files = await listPaperFiles();
  log.info("ExamBank ingest", `CBSE: ${files.length} SQP/MS PDFs discovered across sessions`);

  const byPair = new Map<string, PaperFile[]>();
  for (const file of files) {
    const pairKey = file.file.replace(/-(SQP|MS)\.pdf$/, "");
    const list = byPair.get(pairKey) ?? [];
    list.push(file);
    byPair.set(pairKey, list);
  }

  const rows: RawQuestion[] = [];
  const reports: SourceReport[] = [];
  const failures: { source: string; error: string }[] = [];

  for (const [pairKey, pair] of byPair) {
    const sqp = pair.find((f) => f.kind === "SQP");
    const ms = pair.find((f) => f.kind === "MS");
    if (!sqp || !ms) continue;
    const report: SourceReport = {
      source: pairKey.replace(/^indiaBoards-/, ""),
      papersSeen: 1,
      questionsSeen: 0,
      accepted: 0,
      rejected: {},
    };
    const bump = (reason: string): void => {
      report.rejected[reason] = (report.rejected[reason] ?? 0) + 1;
    };
    reports.push(report);

    try {
      const [sqpText, msText] = await Promise.all([
        extractPdfTextRobust(sqp.url, sqp.file),
        extractPdfTextRobust(ms.url, ms.file),
      ]);
      if (sqpText.replace(/\s/g, "").length < 500 || msText.replace(/\s/g, "").length < 300) {
        bump("pdf-without-text-layer");
        continue;
      }

      const { mcqs, theorySeen } = parseSqpMcqs(sqpText.split("\n"));
      report.rejected["theory-skipped-by-design"] = theorySeen;
      const key = parseMsKeys(msText.split("\n"));

      for (const mcq of mcqs) {
        report.questionsSeen += 1;
        const entry = key.get(mcq.number);
        if (!entry) {
          bump(mcq.sharedOptions ? "shared-mcq-without-key" : "mcq-without-key");
          continue;
        }
        report.accepted += 1;
        rows.push({
          examSlug: sqp.examSlug,
          subjectId: sqp.subjectId,
          year: sqp.year,
          language: "en",
          stem: mcq.stem,
          options: mcq.options,
          answerLetter: entry.letter,
          explanation: entry.explanation || undefined,
          sourceRef: `${pairKey.replace(/^indiaBoards-/, "").replace(/-\d{4}(-term\d)?$/, "")}-sqp${sqp.year}${sqp.term}#q${mcq.number}`,
          maxStemLength: 2500,
          reportSource: report.source,
        });
      }
      log.info(
        "ExamBank ingest",
        `${pairKey.replace(/^indiaBoards-/, "")}: ${mcqs.length} MCQs (key run ${key.size}) → ${report.accepted} accepted`
      );
    } catch (error) {
      failures.push({ source: pairKey, error: (error as Error).message });
      log.error("ExamBank ingest", `${pairKey} FAILED — ${(error as Error).message}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return { rows, reports, failures };
}
