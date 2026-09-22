/**
 * JAMB UTME keyed-PDF adapter helpers — the PDF half of ingest/jamb.ts.
 *
 * The free Nigerian prep sites circulate two families of JAMB past-question
 * PDFs; only the KEYED ones are usable (ingest hard rule: never insert a
 * question whose answer key wasn't found — questions-only archives such as
 * the ubiquitous "1983–2004" papers and myschoolgist's Chemistry / Maths /
 * Government / CRK question PDFs are skipped wholesale):
 *
 *   1. myschoolgist.com "…Past-Questions-And-Answers" PDFs (Biology,
 *      Economics, Literature-in-English; UTME 2010–2018). Layout: one
 *      "UTME <year> <SUBJECT> QUESTIONS" section per year, questions as
 *      "<n>. stem" + "A. … B. …" options (options may share a line), then an
 *      "ANSWER KEYS" block whose rows are "n. L" — often mangled into two
 *      columns ("4. C 31. C") or, in one 2018 paper, into bare letters
 *      (positional fallback, exact-count required).
 *
 *   2. awajis.com per-year papers: "2001/2002/2003/2005 UTME Accounts" and
 *      CRK "UME/UTME 2001–2005, 2010, 2012". Keys read "n. Option L" or
 *      "n. Ans: Option L. Explanation: …" (Accounts) and "n. Option L" +
 *      "Reference: <book> <ch> : <v>" (CRK — scripture citation becomes the
 *      explanation). The 2001 Accounts key has NO header — recovered by
 *      detecting a run of ≥8 consecutive key-pattern lines.
 *
 * PDF text extraction is lossy, so the parser is a tolerant streaming state
 * machine (mirrors ingest/regents.ts): sequential question-number tracking
 * with a small catch-up window, ordered A→E option-marker runs, wrapped
 * option tails (lowercase continuation heuristic), and orphan lines (shared
 * "Use the information below…" tables) flushed to the NEXT question's stem.
 * Anything ambiguous is left for the quality gates in jamb.ts to reject.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { PDFParse } from "pdf-parse";

export const CACHE_DIR = path.resolve(process.cwd(), ".cache", "exambank");

// ─── Download + extraction ─────────────────────────────────────────────────

/** Cache-first binary fetch (reruns must not re-download the PDFs). */
export async function fetchPdfCached(
  url: string,
  basename: string,
  headers: Record<string, string> = {}
): Promise<Buffer> {
  await mkdir(CACHE_DIR, { recursive: true });
  const cachedPath = path.join(CACHE_DIR, basename);
  try {
    const cached = await readFile(cachedPath);
    if (cached.length > 1024 && cached.subarray(0, 4).toString("latin1") === "%PDF") return cached;
  } catch {
    // not cached
  }
  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(url, {
        headers: {
          "User-Agent": "Mozilla/5.0 (learnrithm-exambank-ingest)",
          Accept: "application/pdf,*/*",
          ...headers,
        },
        signal: AbortSignal.timeout(90_000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.length < 1024 || buffer.subarray(0, 4).toString("latin1") !== "%PDF") {
        throw new Error(`not a PDF (${buffer.length} bytes)`);
      }
      await writeFile(cachedPath, buffer);
      return buffer;
    } catch (error) {
      lastError = error;
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
    }
  }
  throw new Error(`${url} failed after 3 attempts: ${(lastError as Error).message}`);
}

export async function extractPdfText(buffer: Buffer): Promise<string> {
  const parser = new PDFParse({ data: buffer });
  try {
    const result = await parser.getText();
    return result.text ?? "";
  } finally {
    await parser.destroy();
  }
}

// ─── Question-block parsing ────────────────────────────────────────────────

/** One question lifted from a PDF section, before quality gates. */
export interface PdfQuestionBlock {
  number: number;
  stem: string;
  options: string[];
}

const NOISE_LINES = [
  /^--\s*\d+\s+of\s+\d+\s*--$/,
  /^www\.myschoolgist\.com$/i,
  /^download myschoolgist/i,
  /^stay updated/i,
  /^jambnews\.ng$/i,
  /^page \d+/i,
  /^\d{1,3}$/,
];

function isNoise(line: string): boolean {
  return NOISE_LINES.some((re) => re.test(line));
}

/** Option markers: "A." / "A)" / "A:" at line start or after whitespace. */
const OPTION_MARKER = /(?:^|\s)([A-E])[.:)]\s*/g;

/**
 * Lines that introduce shared context (data tables, "based on the novel…")
 * for the FOLLOWING question — they flush out of the current block and
 * prepend to the next block's stem.
 */
const CONTEXT_START =
  /^(?:use (?:the|this) (?:information|table|data|diagram|figure|passage|diagrams|tables)|given:?|the (?:following|information|table|data) (?:below|above)|from the (?:information|table|data)|questions? \d+ (?:to|and) \d+ (?:are|is) based)/i;

/**
 * Streaming MCQ parser. A question start is a line beginning "<n>." (or
 * "<n>"/"<n:" etc.) whose remainder is empty or starts with a letter —
 * table rows ("8 20"), figure axes ("1 8 8 --") and wrapped numerals never
 * qualify. Numbers only need to be UNIQUE per section, not sequential: PDF
 * text extraction sometimes emits blocks out of order, and the answer key is
 * joined by number anyway. Option letters must appear in strict A→(E)
 * order; markers out of order are treated as literal text.
 */
export function parseQuestionBlocks(lines: string[]): {
  blocks: PdfQuestionBlock[];
  blocksDetected: number;
} {
  const blocks: {
    number: number;
    stemLines: string[];
    options: { letter: string; text: string }[];
    pending: string[];
  }[] = [];
  let current: (typeof blocks)[number] | null = null;
  let pending: string[] = [];
  const seen = new Set<number>();

  const close = (): void => {
    if (current) blocks.push(current);
    current = null;
  };

  for (const raw of lines) {
    const line = raw.replace(/\s+$/, "");
    if (!line || isNoise(line.trim())) continue;
    const trimmed = line.trim();

    // Possible question start: "<n>. stem…" / bare "<n>." continuation page.
    // Remainder must be empty or start with a letter/quote/bracket — table
    // rows ("8 20") and figure axes ("1 8 8 --") never qualify.
    const start = trimmed.match(/^(\d{1,3})[.:)\s]\s*(.*)$/);
    const rest = start?.[2] ?? "";
    const restFirst = rest[0];
    const restIsStemLike =
      rest === "" ||
      (restFirst !== undefined && (/[A-Za-z]/.test(restFirst) || `"'‘’“”([`.includes(restFirst)));
    if (start && restIsStemLike) {
      const n = Number(start[1]);
      if (n >= 1 && n <= 200 && !seen.has(n)) {
        seen.add(n);
        close();
        current = { number: n, stemLines: [...pending, rest.trim()], options: [], pending: [] };
        pending = [];
        continue;
      }
    }

    if (CONTEXT_START.test(trimmed)) {
      if (current && current.options.length > 0) pending.push(trimmed);
      else if (current) current.stemLines.push(trimmed);
      else pending.push(trimmed);
      continue;
    }

    if (!current) {
      pending.push(trimmed);
      continue;
    }

    // Option markers on this line (there may be several: "A. x B. y").
    OPTION_MARKER.lastIndex = 0;
    const markers: { letter: string; start: number; end: number }[] = [];
    for (const match of trimmed.matchAll(OPTION_MARKER)) {
      markers.push({
        letter: match[1],
        start: match.index ?? 0,
        end: (match.index ?? 0) + match[0].length,
      });
    }

    if (markers.length > 0) {
      let cursor = 0;
      for (const marker of markers) {
        const nextLetter = String.fromCharCode("A".charCodeAt(0) + current.options.length);
        if (marker.letter !== nextLetter) continue; // out of order → literal text
        const before = trimmed.slice(cursor, marker.start).trim();
        if (current.options.length === 0) {
          if (before) current.stemLines.push(before);
        } else {
          const last = current.options[current.options.length - 1];
          if (before && last.text.length < 300) last.text = `${last.text} ${before}`.trim();
        }
        current.options.push({ letter: marker.letter, text: "" });
        cursor = marker.end;
      }
      const tail = trimmed.slice(cursor).trim();
      if (current.options.length > 0 && tail) {
        const last = current.options[current.options.length - 1];
        if (last.text.length < 300) last.text = `${last.text} ${tail}`.trim();
        else pending.push(tail);
      } else if (current.options.length === 0 && tail) {
        current.stemLines.push(tail);
      }
      continue;
    }

    // Plain line: wrapped option tail (starts lowercase) or stem wrap; any
    // other shape (table rows, currency columns) flushes to the next stem.
    const last = current.options[current.options.length - 1];
    if (current.options.length > 0 && last && /^[a-z0-9([."'‘“]/.test(trimmed) && last.text.length < 300) {
      last.text = `${last.text} ${trimmed}`.trim();
    } else if (current.options.length > 0) {
      pending.push(trimmed);
    } else {
      current.stemLines.push(trimmed);
    }
  }
  close();

  const parsed = blocks
    .filter((block) => block.options.length >= 3)
    .map((block) => ({
      number: block.number,
      stem: block.stemLines.join(" ").replace(/\s+/g, " ").trim(),
      options: block.options.map((option) => option.text.replace(/\s+/g, " ").trim()),
    }));
  return { blocks: parsed, blocksDetected: blocks.length };
}

// ─── Answer-key parsing ────────────────────────────────────────────────────

export interface PdfKeyEntry {
  letter: string;
  explanation?: string;
}

export type KeyPairMode = "letter" | "option";

export interface KeyBlockConfig {
  /** Header lines that open an answer-key block. */
  keyHeader: RegExp;
  /** "n. L" (myschoolgist) or "n. Option L" / "n. Ans: Option L" (awajis). */
  pairMode: KeyPairMode;
  /** Allow a bare-letter positional key (myschoolgist 2018 Biology). */
  bareLetters: boolean;
}

/** Numbered pairs inside a key block, tolerant of two-column mangling. */
function extractPairs(text: string, pairMode: KeyPairMode): { number: number; letter: string }[] {
  const pairs: { number: number; letter: string }[] = [];
  const re =
    pairMode === "option"
      ? /(\d{1,3})\s*[.:)]\s*(?:an(?:s)?\s*:\s*)?option\s+([A-E])(?![a-z])/gi
      : /(\d{1,3})\s*[.:)]\s*([A-E])(?![A-Za-z0-9])/g;
  for (const match of text.matchAll(re)) {
    const number = Number(match[1]);
    if (number >= 1 && number <= 200) pairs.push({ number, letter: match[2].toUpperCase() });
  }
  return pairs;
}

/**
 * Chars a clean Nigerian exam PDF may legitimately contain: Latin + accents,
 * general punctuation (curly quotes, dashes), currency (₦), and basic math
 * arrows. Anything else (Syriac/Oriya glyph garbage, RTL runs) is exotic.
 */
// eslint-disable-next-line no-control-regex -- the \u0000 lower bound is deliberate (controls are never exotic, they are gated separately)
const EXOTIC_CHAR = /[^\u0000-\u024F\u2000-\u206F\u20A0-\u20CF\u2190-\u22FF]/u;

export function hasExoticGlyphs(text: string): boolean {
  let exotic = 0;
  for (const char of text) if (EXOTIC_CHAR.test(char)) exotic++;
  return exotic > 3 || (exotic > 0 && exotic / text.length > 0.05);
}

/**
 * Parse one section's answer key from its lines. Returns the key map plus
 * explanations when the source carries them:
 *   - awajis Accounts: "n. Ans: Option L. Explanation: …" (multi-line, kept
 *     only if printable — those PDFs render some maths fonts as RTL garbage);
 *   - awajis CRK: "Reference: Book ch : v" lines attach to the preceding
 *     numbered answer.
 */
export function parseKeyBlock(lines: string[], config: KeyBlockConfig): Map<number, PdfKeyEntry> {
  const key = new Map<number, PdfKeyEntry>();
  const bare: string[] = [];
  let inKey = false;
  let lastNumber = 0;
  let explanationBuffer: string[] = [];

  const flushExplanation = (): void => {
    if (lastNumber === 0 || explanationBuffer.length === 0) return;
    const entry = key.get(lastNumber);
    const text = explanationBuffer.join(" ").replace(/\s+/g, " ").trim();
    // Drop glyph garbage the extractor produced (Accounts 2003 renders some
    // maths as Syriac/Oriya); keep the line only if it survives mostly intact.
    const clean = text.replace(new RegExp(EXOTIC_CHAR.source, "gu"), "");
    if (entry && !entry.explanation && text.length >= 10 && clean.length / text.length > 0.9 && clean.length <= 600) {
      entry.explanation = clean;
    }
    explanationBuffer = [];
  };

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    if (config.keyHeader.test(line)) {
      inKey = true;
      // Some header lines carry the first pair(s): "ANSWER KEYS: 26. A".
      for (const pair of extractPairs(line, config.pairMode)) {
        key.set(pair.number, { letter: pair.letter });
        lastNumber = pair.number;
      }
      continue;
    }
    if (!inKey) continue;
    if (/^--\s*\d+\s+of\s+\d+\s*--$/.test(line) || isNoise(line)) continue;

    const pairs = extractPairs(line, config.pairMode);
    if (pairs.length > 0) {
      flushExplanation();
      for (const pair of pairs) {
        key.set(pair.number, { letter: pair.letter });
        lastNumber = pair.number;
      }
      // "n. Ans: Option L. Explanation: …" — remainder of the same line.
      const explanationMatch = line.match(/explanation\s*[:;]\s*(.+)$/i);
      if (explanationMatch) explanationBuffer.push(explanationMatch[1]);
      continue;
    }

    const reference = line.match(/^reference\s*:\s*(.+)$/i);
    if (reference && lastNumber > 0) {
      const entry = key.get(lastNumber);
      const ref = reference[1].replace(/\s+/g, " ").trim();
      if (entry && !entry.explanation && ref.length >= 4) {
        entry.explanation = `Bible reference: ${ref}`;
      }
      continue;
    }

    if (config.bareLetters && /^[A-E](?:\.|)$/.test(line)) {
      bare.push(line[0]);
      continue;
    }

    if (/^[A-Za-z(\d"'[]/.test(line) && lastNumber > 0) {
      explanationBuffer.push(line);
    }
  }
  flushExplanation();

  // Positional fallback for headerless bare-letter keys: only when the count
  // matches exactly — one off and every mapping after it is wrong.
  if (key.size === 0 && config.bareLetters && bare.length > 0) {
    bare.forEach((letter, index) => key.set(index + 1, { letter }));
  }
  return key;
}

/**
 * awajis-style keys sometimes have no header at all (2001 Accounts): recover
 * them by merging any run of ≥8 consecutive "n. Option L" lines.
 */
export function detectUnheadedKeyRuns(lines: string[]): Map<number, PdfKeyEntry> {
  const key = new Map<number, PdfKeyEntry>();
  let run: { number: number; letter: string }[] = [];
  const absorb = (): void => {
    if (run.length >= 8) for (const pair of run) key.set(pair.number, { letter: pair.letter });
    run = [];
  };
  for (const raw of lines) {
    const pairs = extractPairs(raw.trim(), "option");
    if (pairs.length > 0) run.push(...pairs);
    else absorb();
  }
  absorb();
  return key;
}

// ─── Section model ─────────────────────────────────────────────────────────

export interface PdfSection {
  year: string;
  /** Question-section lines (key block stripped). */
  questionLines: string[];
  /** Answer-key lines (header included), empty when the year has no key. */
  keyLines: string[];
}

export interface SectionSplitConfig {
  /** QUESTION section header; capture group 1 = year. Must not match key headers. */
  sectionHeader: RegExp;
  /** Answer-key block header (checked BEFORE sectionHeader on each line). */
  keyHeader: RegExp;
}

/**
 * A numbered line whose first token is neither a bare option letter nor
 * "Option" — inside an open key block this means the key ended and a
 * headerless question section began (the CRK PDF's "UME CRS 2005" questions
 * follow the 2004 key with no header line the section regex can catch).
 */
const QUESTION_LIKE = /^\d{1,3}[.:)]\s+(?![A-E](?:[\s.:]|$)|(?:Ans?|Option)\b)[A-Z“‘'"'(]/;

/**
 * Split a PDF's lines into year sections, separating each section's question
 * lines from its trailing answer-key block. A section whose key never
 * appears (e.g. the 2013 CRK paper, which ends keyless) yields empty
 * keyLines and is dropped by the caller.
 */
export function splitSections(lines: string[], config: SectionSplitConfig): PdfSection[] {
  const sections: { year: string; questionLines: string[]; keyLines: string[] }[] = [];
  let current: (typeof sections)[number] | null = null;
  let keyOpen = false;

  for (const raw of lines) {
    const line = raw.trim();
    if (config.keyHeader.test(line)) {
      if (current) {
        current.keyLines.push(line);
        keyOpen = true;
      }
      continue;
    }
    const match = line.match(config.sectionHeader);
    if (match) {
      // awajis Accounts repeats the year header right before its "Answers"
      // block ("2002 UTME Accounts" … questions … "2002 UTME Accounts" …
      // "Answers") — a repeat of the CURRENT year continues the section.
      if (current && current.year === match[1]) continue;
      current = { year: match[1], questionLines: [], keyLines: [] };
      sections.push(current);
      keyOpen = false;
      continue;
    }
    if (current) {
      if (keyOpen && QUESTION_LIKE.test(line)) keyOpen = false;
      if (keyOpen) current.keyLines.push(line);
      else current.questionLines.push(line);
    }
  }
  return sections.filter((section) => section.year);
}
