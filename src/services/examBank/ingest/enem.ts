/**
 * ENEM (Exame Nacional do Ensino Médio) ingester — INEP official PDFs
 * (spec: docs/EXAM_BANK_INTEGRATION_PLAN.md §4 "more sources" batch).
 *
 * Source: INEP "Provas e Gabaritos" — every past exam published as free PDFs
 * at https://www.gov.br/inep/pt-br/areas-de-atuacao/avaliacao-e-exames-educacionais/enem/provas-e-gabaritos
 * (hosted on download.inep.gov.br). Each edition has two application days of
 * 90 MCQs each (numbering CONTINUOUS across days: day 1 = 1–90, day 2 =
 * 91–180; four knowledge areas of 45 questions). Only the regular first
 * application, first caderno of each day (CD 1 / CD 5) is ingested; PPL
 * re-application, amplified/braille/ledor and digital variants are ignored.
 *
 * Per-day knowledge-area order VARIES BY YEAR (e.g. 2009 day 1 was CN+CH,
 * 2015 day 1 was CH+CN, 2017+ day 1 is LC+CH) — the mapping is read from
 * each prova's own instruction page ("as questões de número X a Y são
 * relativas à área de …"), with a researched era table as fallback.
 *
 * Era quirks handled:
 *   - gabaritos print "N ⇥LETTER" rows in 1–4 table columns depending on
 *     year (2009 lists four cadernos side by side → first pair only);
 *   - 2016+ day-1 gabaritos carry dual INGLÊS/ESPANHOL letters for
 *     questions 1–5 — the prova prints both language versions under the
 *     same numbers, so those five are skipped entirely;
 *   - annulled questions print "N ⇥Anulado" → no-answer-key reject;
 *   - 2010 is EXCLUDED: that year's PDFs embed a font with a broken CID
 *     mapping, so pdf.js text extraction yields shift-ciphered garbage
 *     (mojibake gate below would reject every block anyway).
 *
 * Shared pipeline rules (mirrors ingest/officialTests.ts):
 *   - downloads cached under .cache/exambank/enem/ (gitignored);
 *   - every candidate passes normalize.toCanonicalQuestion;
 *   - HARD RULE: a question whose correct answer is not in the official
 *     gabarito (missing or annulled) is never inserted;
 *   - ENEM questions glue their advertorial/passage text and the prompt
 *     into one printed block, so every stored row is self-contained by
 *     construction (officialTests' passage rule); stems beyond
 *     ENEM_STEM_MAX chars are rejected rather than excerpted;
 *   - insert is idempotent on contentHash; catalog cache invalidated
 *     once after all writes.
 *
 * Encoding: Portuguese UTF-8 is verified per file before parsing (accent
 * coverage + lowercase-ratio mojibake gate) — "Ciências da Natureza" must
 * extract with intact accents or the file is rejected outright.
 *
 * Run:  npx tsx --env-file .env.development.local src/services/examBank/ingest/enem.ts
 * (a.k.a. npm run ingest:enem)
 */

import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { PDFParse } from "pdf-parse";
import { Prisma } from "@prisma/client";
import prisma from "@/config/db/prisma";
import log from "@/utils/chalkLogger";
import { hashQuestion, toCanonicalQuestion, type CanonicalQuestion } from "../normalize";
import { assertSourceAllowed } from "../licenseGate";
import { invalidateExamBankCache } from "../bankService";

// ─── Exam target ────────────────────────────────────────────────────────────

const EXAM_SLUG = "enem";
const SOURCE_ID = "br-enem";
const LICENSE = "gov-open-data";
const LANGUAGE = "pt-BR";

const SUBJECTS = [
  { id: "linguagens", name: "Linguagens" },
  { id: "matematica", name: "Matemática" },
  { id: "ciencias-humanas", name: "Ciências Humanas" },
  { id: "ciencias-natureza", name: "Ciências da Natureza" },
] as const;

type SubjectId = (typeof SUBJECTS)[number]["id"];

/** Era fallback for which area owns a question-number range on a given day. */
const ERA_AREA_ORDER: Record<string, [SubjectId, SubjectId]> = {
  // day1 pairs. 2009–2016: CH+CN or CN+CH (varies!); 2017+: LC+CH.
  // Populated from the instruction pages verified during research; the
  // prova-parsed mapping below overrides whenever it is found.
  "2009": ["ciencias-natureza", "ciencias-humanas"],
  "2011": ["ciencias-humanas", "ciencias-natureza"],
  "2012": ["ciencias-humanas", "ciencias-natureza"],
  "2013": ["ciencias-humanas", "ciencias-natureza"],
  "2014": ["ciencias-humanas", "ciencias-natureza"],
  "2015": ["ciencias-humanas", "ciencias-natureza"],
  "2016": ["ciencias-humanas", "ciencias-natureza"],
  "2017": ["linguagens", "ciencias-humanas"],
  "2018": ["linguagens", "ciencias-humanas"],
  "2019": ["linguagens", "ciencias-humanas"],
  "2020": ["linguagens", "ciencias-humanas"],
  "2021": ["linguagens", "ciencias-humanas"],
  "2022": ["linguagens", "ciencias-humanas"],
  "2023": ["linguagens", "ciencias-humanas"],
  "2024": ["linguagens", "ciencias-humanas"],
  "2025": ["linguagens", "ciencias-humanas"],
};

// ─── Source files (researched from the INEP year pages) ─────────────────────

interface EnemDay {
  day: 1 | 2;
  prova: string; // question booklet PDF
  gabarito?: string; // separate answer-key PDF (2010 embedded → excluded)
}

interface EnemYearSources {
  year: string;
  d1: EnemDay;
  d2: EnemDay;
}

const DL = "https://download.inep.gov.br";

/** 2010 omitted — CID-broken fonts make its text unrecoverable. */
const ENEM_SOURCES: EnemYearSources[] = [
  {
    year: "2009",
    d1: {
      day: 1,
      prova: `${DL}/educacao_basica/enem/provas/2009/dia1_caderno1_azul.pdf`,
      gabarito: `${DL}/educacao_basica/enem/gabaritos/2009/gabarito_dia1.pdf`,
    },
    d2: {
      day: 2,
      prova: `${DL}/educacao_basica/enem/provas/2009/dia2_caderno5_amarelo.pdf`,
      gabarito: `${DL}/educacao_basica/enem/gabaritos/2009/gabarito_dia2.pdf`,
    },
  },
  {
    year: "2011",
    d1: {
      day: 1,
      prova: `${DL}/educacao_basica/enem/provas/2011/dia1_caderno1_azul.pdf`,
      gabarito: `${DL}/educacao_basica/enem/gabaritos/2011/01_AZUL_GABARITO.pdf`,
    },
    d2: {
      day: 2,
      prova: `${DL}/educacao_basica/enem/provas/2011/dia2_caderno5_amarelo.pdf`,
      gabarito: `${DL}/educacao_basica/enem/gabaritos/2011/05_AMARELO_GABARITO.pdf`,
    },
  },
  {
    year: "2012",
    d1: {
      day: 1,
      prova: `${DL}/educacao_basica/enem/provas/2012/dia1_caderno1_azul.pdf`,
      gabarito: `${DL}/educacao_basica/enem/gabaritos/2012/dia1_azul.pdf`,
    },
    d2: {
      day: 2,
      prova: `${DL}/educacao_basica/enem/provas/2012/dia2_caderno5_amarelo.pdf`,
      gabarito: `${DL}/educacao_basica/enem/gabaritos/2012/dia2_amarelo.pdf`,
    },
  },
  {
    year: "2013",
    d1: {
      day: 1,
      prova: `${DL}/educacao_basica/enem/provas/2013/dia1_caderno1_azul.pdf`,
      gabarito: `${DL}/educacao_basica/enem/gabaritos/2013/dia1_azul.pdf`,
    },
    d2: {
      day: 2,
      prova: `${DL}/educacao_basica/enem/provas/2013/dia2_caderno5_amarelo.pdf`,
      gabarito: `${DL}/educacao_basica/enem/gabaritos/2013/dia2_amarelo.pdf`,
    },
  },
  {
    year: "2014",
    d1: {
      day: 1,
      prova: `${DL}/educacao_basica/enem/provas/2014/2014_PV_impresso_D1_CD1.pdf`,
      gabarito: `${DL}/educacao_basica/enem/gabaritos/2014/CADERNO_1_AZUL_SABADO.pdf`,
    },
    d2: {
      day: 2,
      prova: `${DL}/educacao_basica/enem/provas/2014/2014_PV_impresso_D2_CD5.pdf`,
      gabarito: `${DL}/educacao_basica/enem/gabaritos/2014/CADERNO_5_AMARELO_DOMINGO.pdf`,
    },
  },
  {
    year: "2015",
    d1: {
      day: 1,
      prova: `${DL}/educacao_basica/enem/provas/2015/2015_PV_impresso_D1_CD1.pdf`,
      gabarito: `${DL}/educacao_basica/enem/gabaritos/2015/CADERNO_1_AZUL_SABADO.pdf`,
    },
    d2: {
      day: 2,
      prova: `${DL}/educacao_basica/enem/provas/2015/2015_PV_impresso_D2_CD5.pdf`,
      gabarito: `${DL}/educacao_basica/enem/gabaritos/2015/CADERNO_5_AMARELO_DOMINGO.pdf`,
    },
  },
  {
    year: "2016",
    d1: {
      day: 1,
      prova: `${DL}/educacao_basica/enem/provas/2016/2016_PV_impresso_D1_CD1.pdf`,
      gabarito: `${DL}/educacao_basica/enem/gabaritos/2016/GAB_ENEM_2016_DIA_1_01_AZUL.pdf`,
    },
    d2: {
      day: 2,
      prova: `${DL}/educacao_basica/enem/provas/2016/2016_PV_impresso_D2_CD5.pdf`,
      gabarito: `${DL}/educacao_basica/enem/gabaritos/2016/GAB_ENEM_2016_DIA_2_05_AMARELO.pdf`,
    },
  },
  {
    year: "2017",
    d1: {
      day: 1,
      prova: `${DL}/educacao_basica/enem/provas/2017/2017_PV_impresso_D1_CD1.pdf`,
      gabarito: `${DL}/educacao_basica/enem/gabaritos/2017/cad_1_gabarito_azul_5112017.pdf`,
    },
    d2: {
      day: 2,
      prova: `${DL}/educacao_basica/enem/provas/2017/2017_PV_impresso_D2_CD5.pdf`,
      gabarito: `${DL}/educacao_basica/enem/gabaritos/2017/cad_5_gabarito_amarelo_12112017.pdf`,
    },
  },
  {
    year: "2018",
    d1: {
      day: 1,
      prova: `${DL}/educacao_basica/enem/provas/2018/2018_PV_impresso_D1_CD1.pdf`,
      gabarito: `${DL}/educacao_basica/enem/gabaritos/2018/GAB_ENEM_2018_DIA_1_AZUL.pdf`,
    },
    d2: {
      day: 2,
      prova: `${DL}/educacao_basica/enem/provas/2018/2018_PV_impresso_D2_CD5.pdf`,
      gabarito: `${DL}/educacao_basica/enem/gabaritos/2018/GAB_ENEM_2018_DIA_2_AMARELO.pdf`,
    },
  },
  {
    year: "2019",
    d1: {
      day: 1,
      prova: `${DL}/educacao_basica/enem/provas/2019/2019_PV_impresso_D1_CD1.pdf`,
      gabarito: `${DL}/educacao_basica/enem/gabaritos/2019/gabarito_1_dia_caderno_1_azul_aplicacao_regular.pdf`,
    },
    d2: {
      day: 2,
      prova: `${DL}/educacao_basica/enem/provas/2019/2019_PV_impresso_D2_CD5.pdf`,
      gabarito: `${DL}/educacao_basica/enem/gabaritos/2019/gabarito_2_dia_caderno_5_amarelo_aplicacao_regular.pdf`,
    },
  },
  {
    year: "2020",
    d1: {
      day: 1,
      prova: `${DL}/enem/provas_e_gabaritos/2020_PV_impresso_D1_CD1.pdf`,
      gabarito: `${DL}/enem/provas_e_gabaritos/2020_GB_impresso_D1_CD1.pdf`,
    },
    d2: {
      day: 2,
      prova: `${DL}/enem/provas_e_gabaritos/2020_PV_impresso_D2_CD5.pdf`,
      gabarito: `${DL}/enem/provas_e_gabaritos/2020_GB_impresso_D2_CD5.pdf`,
    },
  },
  {
    year: "2021",
    d1: {
      day: 1,
      prova: `${DL}/enem/provas_e_gabaritos/2021_PV_impresso_D1_CD1.pdf`,
      gabarito: `${DL}/enem/provas_e_gabaritos/2021_GB_impresso_D1_CD1.pdf`,
    },
    d2: {
      day: 2,
      prova: `${DL}/enem/provas_e_gabaritos/2021_PV_impresso_D2_CD5.pdf`,
      gabarito: `${DL}/enem/provas_e_gabaritos/2021_GB_impresso_D2_CD5.pdf`,
    },
  },
  {
    year: "2022",
    d1: {
      day: 1,
      prova: `${DL}/enem/provas_e_gabaritos/2022_PV_impresso_D1_CD1.pdf`,
      gabarito: `${DL}/enem/provas_e_gabaritos/2022_GB_impresso_D1_CD1.pdf`,
    },
    d2: {
      day: 2,
      prova: `${DL}/enem/provas_e_gabaritos/2022_PV_impresso_D2_CD5.pdf`,
      gabarito: `${DL}/enem/provas_e_gabaritos/2022_GB_impresso_D2_CD5.pdf`,
    },
  },
  {
    year: "2023",
    d1: {
      day: 1,
      prova: `${DL}/enem/provas_e_gabaritos/2023_PV_impresso_D1_CD1.pdf`,
      gabarito: `${DL}/enem/provas_e_gabaritos/2023_GB_impresso_D1_CD1.pdf`,
    },
    d2: {
      day: 2,
      prova: `${DL}/enem/provas_e_gabaritos/2023_PV_impresso_D2_CD5.pdf`,
      gabarito: `${DL}/enem/provas_e_gabaritos/2023_GB_impresso_D2_CD5.pdf`,
    },
  },
  {
    year: "2024",
    d1: {
      day: 1,
      prova: `${DL}/enem/provas_e_gabaritos/2024_PV_impresso_D1_CD1.pdf`,
      gabarito: `${DL}/enem/provas_e_gabaritos/2024_GB_impresso_D1_CD1.pdf`,
    },
    d2: {
      day: 2,
      prova: `${DL}/enem/provas_e_gabaritos/2024_PV_impresso_D2_CD5.pdf`,
      gabarito: `${DL}/enem/provas_e_gabaritos/2024_GB_impresso_D2_CD5.pdf`,
    },
  },
  {
    year: "2025",
    d1: {
      day: 1,
      prova: `${DL}/enem/provas_e_gabaritos/2025_PV_impresso_D1_CD1.pdf`,
      gabarito: `${DL}/enem/provas_e_gabaritos/2025_GB_impresso_D1_CD1.pdf`,
    },
    d2: {
      day: 2,
      prova: `${DL}/enem/provas_e_gabaritos/2025_PV_impresso_D2_CD5.pdf`,
      gabarito: `${DL}/enem/provas_e_gabaritos/2025_GB_impresso_D2_CD5.pdf`,
    },
  },
];

// ─── Types ──────────────────────────────────────────────────────────────────

/** A parsed question before quality gates (correctLetter '' = no key). */
interface EnemQuestion {
  number: number;
  subjectId: SubjectId;
  question: string;
  options: string[];
  correctLetter: string;
  sourceRef: string;
}

interface EnemRow {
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

interface EnemParseResult {
  questions: EnemQuestion[];
  blocksSeen: number;
  rejected: Record<string, number>;
}

export interface EnemFileReport {
  file: string;
  blocksSeen: number;
  accepted: number;
  rejected: Record<string, number>;
}

// ─── Download + extraction (same pattern as ingest/officialTests.ts) ────────

const CACHE_DIR = path.resolve(process.cwd(), ".cache", "exambank", "enem");

async function enemFetchPdf(url: string): Promise<Buffer> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const response = await fetch(url, {
        headers: {
          "User-Agent": "Mozilla/5.0 (learnrithm-exambank-ingest)",
          Accept: "application/pdf,*/*",
        },
        signal: AbortSignal.timeout(240_000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const buffer = Buffer.from(await response.arrayBuffer());
      if (!enemIsPdf(buffer)) {
        throw new Error(
          `not a PDF (${buffer.length} bytes, starts "${buffer.subarray(0, 24).toString("latin1").replace(/\s+/g, " ")}")`
        );
      }
      return buffer;
    } catch (error) {
      lastError = error;
      if (attempt < 4) await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
    }
  }
  throw new Error(`${url} failed: ${(lastError as Error).message}`);
}

/** A plausible PDF — head check only; completeness is proven by pdf-parse
 * (INEP serves files with trailing junk past %%EOF, so a tail check is
 * unreliable). */
function enemIsPdf(buffer: Buffer): boolean {
  return buffer.length > 2048 && buffer.subarray(0, 4).toString("latin1") === "%PDF";
}

/**
 * Cache-first fetch — reruns must not re-download ~120 MB of PDFs. A cached
 * file that fails text extraction (truncated transfer) is deleted and
 * re-downloaded once via `enemRefreshCached`.
 */
async function enemFetchPdfCached(url: string, basename: string): Promise<Buffer> {
  const cachedPath = path.join(CACHE_DIR, basename);
  try {
    const cached = await readFile(cachedPath);
    if (enemIsPdf(cached)) return cached;
  } catch {
    // not cached
  }
  const buffer = await enemFetchPdf(url);
  await writeFile(cachedPath, buffer);
  return buffer;
}

/** Drop a broken cache entry and re-download. */
async function enemRefreshCached(url: string, basename: string): Promise<Buffer> {
  await rm(path.join(CACHE_DIR, basename), { force: true });
  const buffer = await enemFetchPdf(url);
  await writeFile(path.join(CACHE_DIR, basename), buffer);
  return buffer;
}

/**
 * Extract with a hard timeout — a truncated PDF can send pdf.js into a
 * pathological recovery loop that never rejects.
 */
async function enemExtractPdfText(buffer: Buffer): Promise<string> {
  const parser = new PDFParse({ data: buffer });
  let timer: NodeJS.Timeout | undefined;
  try {
    const text = await Promise.race([
      parser.getText().then((result) => result.text ?? ""),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("pdf text extraction timed out")), 150_000);
      }),
    ]);
    return text;
  } finally {
    if (timer) clearTimeout(timer);
    await parser.destroy().catch(() => undefined);
  }
}

// ─── Encoding verification (Portuguese UTF-8 must be intact) ─────────────────

const PT_ACCENT_SOURCE = "ãáàâéêíóôõúçÃÁÀÂÉÊÍÓÔÕÚÇ";
const PT_ACCENTS = new RegExp(`[${PT_ACCENT_SOURCE}]`); // no /g — safe for .test()
const PT_ACCENTS_GLOBAL = new RegExp(`[${PT_ACCENT_SOURCE}]`, "g");

/**
 * A real ENEM booklet is tens of thousands of chars of Portuguese prose —
 * accented characters must appear and lowercase must dominate. The 2010
 * family (CID-broken fonts) fails both: everything extracts as shifted
 * uppercase garbage.
 */
export function enemTextEncodingOk(text: string): { ok: boolean; reason?: string } {
  const letters = text.replace(/[^A-Za-zÀ-ÿ]/g, "");
  if (letters.length < 2000) return { ok: false, reason: "too-little-text" };
  const accents = (text.match(PT_ACCENTS_GLOBAL) ?? []).length;
  if (accents < 50) return { ok: false, reason: "no-accents" };
  const lower = text.match(/[a-zà-ÿ]/g)?.length ?? 0;
  if (lower / letters.length < 0.5) return { ok: false, reason: "mojibake-cipher" };
  // Healthy INEP extractions carry ZERO control characters; the 2021 family
  // embeds a cipher font that maps glyphs INTO the C0 range (~59% of chars).
  const control = [...text].filter((char) => {
    const code = char.codePointAt(0) ?? 0;
    return code < 32 && code !== 9 && code !== 10 && code !== 13;
  }).length;
  if (control / text.length > 0.02) return { ok: false, reason: "control-char-contamination" };
  return { ok: true };
}

// ─── Line hygiene ────────────────────────────────────────────────────────────

/** Justification tabs are spacing, not dropped glyphs — fold to spaces. */
function enemFoldLine(raw: string): string {
  return raw.replace(/\t/g, " ").replace(/\s+$/, "");
}

/** Printed page furniture that would otherwise glue into stems. */
const ENEM_NOISE = [
  /^-- \d+ of \d+ --$/,
  /^20\d{2}$/, // bare year in the page footer
  /^\*[A-Z0-9]{6,}\*$/, // caderno codes (*AZUL75SAB2*, *010175AZ9*)
  /^Rascunho$/i,
  /^Página \d+$/i,
  /^Page \d+( of \d+)?$/i,
  /^Prova de /i,
  /^Exame Nacional do Ensino Médio$/i,
  /^Ministério$/i,
  /^da Educação$/i,
  /^CADERNO$/i,
  /^\d+[º°]? ?DIA$/i,
  /^Gabarito 20\d{2}$/i,
  /^Caderno \d+ ?– ?\w+$/i,
  /^Caderno$/i,
  /^\d+AZUL\d*$/i,
  // running footers, e.g. "CH - 1º dia | Caderno 1 - AZUL - Página 2",
  // the 2020s variant "LC | 2º dia | D5 - Amarelo | Página 3" and the
  // 2022 forms "2 LC - 1° dia | Caderno 1 - AZUL - 1ª Aplicação" /
  // "LC - 1° dia | Caderno 1 - AZUL - 1ª Aplicação 3".
  /^[A-Z]{2} [-|] \d+º dia \|.*Página \d+$/i,
  /^[\d\s]*[A-Z]{2} - \d+[º°] dia \|/i,
  // section banners between blocks
  /^CIÊNCIAS HUMANAS$/i,
  /^CIÊNCIAS DA NATUREZA$/i,
  /^LINGUAGENS, CÓDIGOS$/i,
  /^MATEMÁTICA( E SUAS TECNOLOGIAS)?$/i,
  /^E SUAS TECNOLOGIAS$/i,
  /^Questões de \d+ a \d+$/i,
  /^L E I A .{0,40}S E G U I N T E S/i, // 2009 letter-spaced header
  /^Transcreva o texto abaixo para a .*(Folha|folha) de Redação$/i,
  /^Texto Definitivo – Folha de Redação Enem 20\d{2}$/i,
  /^A COR DA CAPA DO SEU CADERNO DE QUESTÕES É .+$/i,
];

function enemIsNoise(line: string): boolean {
  if (ENEM_NOISE.some((re) => re.test(line))) return true;
  // 2020s running footer, e.g. "LINGUAGENS, CÓDIGOS E SUAS TECNOLOGIAS E
  // REDAÇÃO • 1º DIA • CADERNO 1 • AZUL • 2".
  const bullets = (line.match(/•/g) ?? []).length;
  if (bullets >= 3 && line === line.toUpperCase() && /\d/.test(line)) return true;
  // INEP watermark bands ("ENEM2024ENEM2024…" repeated dozens of times).
  if ((line.match(/ENEM20/g) ?? []).length >= 4) return true;
  return false;
}

/** Strip inline watermark bands, caderno codes and footer tails. */
function enemStripWatermarks(text: string): string {
  return text
    .replace(/(?:ENEM20\d{2}){2,}/g, " ")
    .replace(/(?:ENEM 20\d{2}[\s–-]*){2,}/gi, " ")
    .replace(/ENEM20[E\d]\d/g, " ")
    .replace(/\*[A-Z0-9]{6,}\*/g, " ")
    .replace(/ ?\d*\s*[A-Z]{2} - \d+[º°] dia \|.*$/i, "");
}

// ─── Subject-range mapping (from the prova's own instruction page) ──────────

/** "CIÊNCIAS DA NATUREZA e suas Tecnologias" → ciencias-natureza. */
function enemAreaNameToSubject(area: string): SubjectId | null {
  const normalized = area
    .trim()
    .replace(/\s+/g, " ")
    .replace(/^(de|a|à)\s+/i, "")
    .toUpperCase();
  if (normalized.startsWith("CIÊNCIAS DA NATUREZA") || normalized.startsWith("CIENCIAS DA NATUREZA")) {
    return "ciencias-natureza";
  }
  if (normalized.startsWith("CIÊNCIAS HUMANAS") || normalized.startsWith("CIENCIAS HUMANAS")) {
    return "ciencias-humanas";
  }
  if (normalized.startsWith("LINGUAGENS")) return "linguagens";
  if (normalized.startsWith("MATEM")) return "matematica";
  return null;
}

/**
 * Build number → subjectId from instruction lines like
 * "a) as questões de número 1 a 45 são relativas à área de
 *  Ciências Humanas e suas Tecnologias;" (2009: "a." bullets, sometimes
 * dropping the "de"; the area name may wrap onto following lines).
 */
export function enemParseSubjectRanges(lines: string[]): Map<number, SubjectId> {
  const ranges: { from: number; to: number; subjectId: SubjectId }[] = [];
  const rangeRe = /quest[õo]es de n[úu]mero (\d{1,3}) a (\d{1,3})[,;]? (?:s[ãa]o )?relativas [àa] [áa]rea( de)?/i;
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i]?.match(rangeRe);
    if (!match) continue;
    let area = lines[i]?.slice((match.index ?? 0) + match[0].length) ?? "";
    let subjectId = enemAreaNameToSubject(area);
    let lookahead = 1;
    // Area name may wrap; also the line may carry only the bare range.
    while (!subjectId && lookahead <= 2 && i + lookahead < lines.length) {
      area = `${area} ${lines[i + lookahead] ?? ""}`;
      subjectId = enemAreaNameToSubject(area);
      lookahead++;
    }
    if (subjectId) {
      ranges.push({ from: Number(match[1]), to: Number(match[2]), subjectId });
    }
  }
  const map = new Map<number, SubjectId>();
  for (const range of ranges) {
    for (let n = range.from; n <= range.to; n++) map.set(n, range.subjectId);
  }
  return map;
}

/** Fill any unmapped numbers from the researched era table. */
function enemSubjectForNumber(
  number: number,
  parsed: Map<number, SubjectId>,
  year: string,
  day: 1 | 2
): SubjectId | null {
  const fromPdf = parsed.get(number);
  if (fromPdf) return fromPdf;
  const era = ERA_AREA_ORDER[year];
  if (!era) return null;
  const slot = day === 1 ? number <= 45 ? 0 : 1 : number <= 135 ? 0 : 1;
  return era[slot] ?? null;
}

// ─── Gabarito parsing ────────────────────────────────────────────────────────

export interface EnemGabaritoKey {
  letter: string;
  /** Dual INGLÊS/ESPANHOL rows (2017+ day 1, questions 1–5). */
  ingles?: string;
  espanhol?: string;
  annulled?: boolean;
}

/**
 * Universal gabarito parser. Key rows print as digit/letter token runs —
 * one table column ("46 ⇥C"), two ("01 ⇥E ⇥46 ⇥B"), dual-language
 * ("1 ⇥D ⇥E") or four cadernos side by side ("1 C 1 C 1 D 1 B", 2009 →
 * firstPairOnly). "N ⇥Anulado" marks annulled questions.
 */
export function enemParseGabarito(text: string, firstPairOnly = false): Map<number, EnemGabaritoKey> {
  const isNumber = (token: string): boolean => /^\d{1,3}$/.test(token);
  const isLetter = (token: string): boolean => /^[A-E]$/.test(token);
  const map = new Map<number, EnemGabaritoKey>();

  for (const raw of text.split("\n")) {
    // Keep only table-shaped tokens; header fragments ("INGLÊS", "–") that
    // share a row with real cells are dropped in place (2013 D2 prints
    // "INGLÊS ⇥ESPANHOL ⇥136 ⇥E").
    const tokens = raw
      .replace(/\t/g, " ")
      .trim()
      .split(/\s+/)
      .filter((token) => /^(\d{1,3}|[A-E]|Anulado)$/i.test(token));
    if (tokens.length < 2) continue;

    const pairs: { n: number; letter: string; espanhol?: string }[] = [];
    let i = 0;
    while (i < tokens.length) {
      const token = tokens[i] ?? "";
      if (!isNumber(token)) {
        i++;
        continue;
      }
      const n = Number(token);
      const a = tokens[i + 1] ?? "";
      const b = tokens[i + 2] ?? "";
      if (a === "Anulado") {
        pairs.push({ n, letter: "" });
        i += 2;
        continue;
      }
      if (isLetter(a) && isLetter(b)) {
        // Dual-language cell: number + INGLÊS + ESPANHOL letters
        // ("91 ⇥C ⇥E ⇥137 ⇥D" also carries the next column's pair).
        pairs.push({ n, letter: a, espanhol: b });
        i += 3;
        continue;
      }
      if (isLetter(a)) {
        pairs.push({ n, letter: a });
        i += 2;
        continue;
      }
      i++;
    }

    const take = firstPairOnly ? pairs.slice(0, 1) : pairs;
    for (const pair of take) {
      if (pair.n <= 0 || pair.n > 180) continue;
      if (pair.letter === "" && pair.espanhol === undefined) {
        if (!map.has(pair.n)) map.set(pair.n, { letter: "", annulled: true });
        continue;
      }
      if (!map.has(pair.n)) {
        map.set(pair.n, {
          letter: pair.letter,
          ...(pair.espanhol !== undefined ? { ingles: pair.letter, espanhol: pair.espanhol } : {}),
        });
      }
    }
  }
  return map;
}

// ─── Prova parsing ───────────────────────────────────────────────────────────

const ENEM_QUESTION_MARKER = /^QUEST[ÃA]O\s+(\d{1,3})$/i;

/** Option line: "A text…", "A) text", "(A) text" — letter must sit alone. */
const ENEM_OPTION_LINE = /^(\(?([A-E])[.)]?)\s+(\S.*)$/;

/**
 * The LAST complete sequential A→E run in a block is its option set.
 * Wrapped lines between/after markers append to the open option; a
 * Portuguese stem line starting with "A " can spawn a candidate run, but
 * only a full A→B→C→D→E completion wins, and later (lower) candidates are
 * preferred — the options are always the last run before the next marker.
 */
function enemFindOptions(blockLines: string[]): { stemLines: string[]; options: string[] } | null {
  const aLines: number[] = [];
  for (let i = 0; i < blockLines.length; i++) {
    const match = (blockLines[i] ?? "").match(ENEM_OPTION_LINE);
    if (match && match[2] === "A") aLines.push(i);
  }
  for (let c = aLines.length - 1; c >= 0; c--) {
    const start = aLines[c];
    if (start === undefined) continue;
    const first = (blockLines[start] ?? "").match(ENEM_OPTION_LINE);
    if (!first) continue;

    const optionTexts: string[] = [first[3] ?? ""];
    let expected = "B";
    for (let i = start + 1; i < blockLines.length; i++) {
      const line = blockLines[i] ?? "";
      const match = line.match(ENEM_OPTION_LINE);
      if (match && match[2] === expected) {
        optionTexts.push(match[3] ?? "");
        expected = String.fromCharCode(expected.charCodeAt(0) + 1);
        continue;
      }
      // Wrapped continuation of whichever option is open.
      const open = optionTexts[optionTexts.length - 1];
      if (open !== undefined) optionTexts[optionTexts.length - 1] = `${open} ${line}`;
    }
    if (expected <= "E") continue; // run never completed
    const options = optionTexts.map((text) => enemCleanText(text));
    if (options.length !== 5 || options.some((option) => !option)) continue;
    return { stemLines: blockLines.slice(0, start), options };
  }
  return null;
}

function enemCleanText(text: string): string {
  return enemStripWatermarks(text.replace(/\s+/g, " ")).replace(/\s+/g, " ").trim();
}

/**
 * Parse one prova booklet. Questions print as "QUESTÃO N" blocks of glued
 * passage + prompt + five A–E options; the knowledge area comes from the
 * instruction-page ranges (era fallback above). `skipFl` drops the
 * foreign-language items (2017+ day 1: Q1–5; 2011–2016 day 2: Q91–95) —
 * the prova prints Inglês and Espanhol versions under the same numbers, so
 * which block the gabarito letter belongs to is ambiguous.
 */
export function enemParseProva(
  text: string,
  year: string,
  day: 1 | 2,
  keys: Map<number, EnemGabaritoKey>,
  options: { skipFl?: boolean; flRange?: { from: number; to: number } } = {}
): EnemParseResult {
  const questions: EnemQuestion[] = [];
  const rejected: Record<string, number> = {};
  let blocksSeen = 0;
  const bump = (reason: string): void => {
    rejected[reason] = (rejected[reason] ?? 0) + 1;
  };

  const folded = text.split("\n").map(enemFoldLine);
  const lines = folded.filter((line) => line.trim() !== "" && !enemIsNoise(line.trim()));

  // Ranges must be parsed BEFORE noise filtering — the area names themselves
  // ("Matemática e suas Tecnologias") double as section-banner noise.
  const subjectRanges = enemParseSubjectRanges(folded.filter((line) => line.trim() !== ""));

  // Slice into marker-delimited blocks.
  const markerIndex: { number: number; line: number }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const match = (lines[i] ?? "").trim().match(ENEM_QUESTION_MARKER);
    if (match) markerIndex.push({ number: Number(match[1]), line: i });
  }

  for (let b = 0; b < markerIndex.length; b++) {
    const marker = markerIndex[b];
    if (!marker) continue;
    const next = markerIndex[b + 1]?.line ?? lines.length;
    const blockLines = lines.slice(marker.line + 1, next).map((line) => line.trim());
    blocksSeen++;

    const flRange = options.flRange ?? { from: 1, to: 5 };
    if (options.skipFl && marker.number >= flRange.from && marker.number <= flRange.to) {
      bump("foreign-language-skipped");
      continue;
    }

    const key = keys.get(marker.number);
    if (!key || key.annulled || !key.letter) {
      bump(key?.annulled ? "annulled" : "no-answer-key");
      continue;
    }

    const subjectId = enemSubjectForNumber(marker.number, subjectRanges, year, day);
    if (!subjectId) {
      bump("subject-unmapped");
      continue;
    }

    const parsed = enemFindOptions(blockLines);
    if (!parsed) {
      bump("incomplete-options");
      continue;
    }

    const stem = enemCleanText(parsed.stemLines.join(" "));
    if (!stem) {
      bump("empty-stem");
      continue;
    }

    questions.push({
      number: marker.number,
      subjectId,
      question: stem,
      options: parsed.options,
      correctLetter: key.letter,
      sourceRef: `enem-${year}-d${day}-q${String(marker.number).padStart(3, "0")}`,
    });
  }

  return { questions, blocksSeen, rejected };
}

// ─── Quality gates ───────────────────────────────────────────────────────────

/**
 * Visual context the extracted text cannot carry. Portuguese noun refs are
 * gated hard; "quadro" is deliberately NOT gated (it doubles as ordinary
 * prose — "no atual quadro…").
 */
const ENEM_FIGURE_REF =
  /\b(figuras?|gr[áa]ficos?|mapas?|tabelas?|esquemas?|imagens?|desenhos?|quadrinhos?|tirinhas?|charges?)\b|segmentos? de reta|s[íi]mbolos? (?:apresentad|indicad)/i;

// eslint-disable-next-line no-control-regex -- matching control chars is the point
const ENEM_CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/;

const ENEM_STEM_MAX = 2800;
const ENEM_OPTION_MAX = 480; // 2009-era LC options run genuinely long

function enemGateAndBuild(
  q: EnemQuestion
): { ok: true; row: EnemRow } | { ok: false; reason: string } {
  const reject = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

  if (!q.correctLetter) return reject("no-answer-key"); // hard rule
  if (!q.question) return reject("empty-stem");
  if (q.question.length > ENEM_STEM_MAX) return reject("stem-too-long");
  if (q.options.some((option) => !option)) return reject("empty-option");
  if (q.options.some((option) => option.length > ENEM_OPTION_MAX)) return reject("option-too-long");
  if (ENEM_CONTROL_CHARS.test(q.question) || q.options.some((o) => ENEM_CONTROL_CHARS.test(o))) {
    return reject("control-chars");
  }
  if (ENEM_FIGURE_REF.test(q.question)) return reject("figure-ref");
  if (q.options.some((option) => ENEM_FIGURE_REF.test(option))) return reject("figure-ref");

  const canonical = toCanonicalQuestion({
    question: q.question,
    options: q.options,
    correctOption: q.correctLetter,
    difficulty: "medium",
  });
  if (!canonical.ok) return reject(`canonical: ${canonical.error}`);

  const question: CanonicalQuestion = canonical.value;
  return {
    ok: true,
    row: {
      contentHash: hashQuestion(question),
      examSlug: EXAM_SLUG,
      subjectId: q.subjectId,
      year: "",
      language: LANGUAGE,
      question: question.question,
      options: question.options,
      correctAnswer: question.correctAnswer,
      explanation: null, // INEP publishes keys only, no per-question rationale
      difficulty: question.difficulty ?? "medium",
      sourceDataset: SOURCE_ID,
      sourceRef: q.sourceRef,
    },
  };
}

// ─── Per-file orchestration ──────────────────────────────────────────────────

function enemRunFile(
  file: string,
  year: string,
  questions: EnemQuestion[],
  rejectedInParse: Record<string, number>
): { rows: EnemRow[]; report: EnemFileReport } {
  const report: EnemFileReport = { file, blocksSeen: 0, accepted: 0, rejected: { ...rejectedInParse } };
  const rows: EnemRow[] = [];
  for (const question of questions) {
    report.blocksSeen++;
    const built = enemGateAndBuild(question);
    if (built.ok) {
      rows.push({ ...built.row, year });
      report.accepted++;
    } else {
      report.rejected[built.reason] = (report.rejected[built.reason] ?? 0) + 1;
    }
  }
  return { rows, report };
}

/** Extract text, re-downloading once when a cached transfer was truncated. */
async function enemExtractWithRefresh(
  url: string,
  basename: string
): Promise<string> {
  const buffer = await enemFetchPdfCached(url, basename);
  try {
    return await enemExtractPdfText(buffer);
  } catch (error) {
    log.warn(
      "ExamBank ingest",
      `${basename} failed text extraction (${(error as Error).message}) — re-downloading once`
    );
    const fresh = await enemRefreshCached(url, basename);
    return enemExtractPdfText(fresh);
  }
}

async function enemProcessDay(
  sources: EnemYearSources,
  daySources: EnemDay
): Promise<{ rows: EnemRow[]; reports: EnemFileReport[]; error?: string }> {
  const tag = `${sources.year}_D${daySources.day}`;
  try {
    const gabaritoText = daySources.gabarito
      ? await enemExtractWithRefresh(daySources.gabarito, `${tag}_gab.pdf`)
      : "";
    const provaText = await enemExtractWithRefresh(daySources.prova, `${tag}_prova.pdf`);

    const encoding = enemTextEncodingOk(provaText);
    if (!encoding.ok) {
      log.error("ExamBank ingest", `${tag} prova FAILED encoding check (${encoding.reason}) — skipped`);
      return {
        rows: [],
        reports: [
          { file: `${tag}_prova.pdf`, blocksSeen: 0, accepted: 0, rejected: { [`encoding-${encoding.reason}`]: 1 } },
        ],
        error: `encoding-${encoding.reason}`,
      };
    }

    const keys = daySources.gabarito
      ? enemParseGabarito(gabaritoText, sources.year === "2009")
      : new Map<number, EnemGabaritoKey>();
    // Foreign-language (Inglês/Espanhol) dual prints: 2017+ day 1 (Q1–5),
    // 2011–2016 day 2 (Q91–95, opening the LC block).
    const yearNum = Number(sources.year);
    const skipFl =
      (yearNum >= 2017 && daySources.day === 1) ||
      (yearNum >= 2011 && yearNum <= 2016 && daySources.day === 2);
    const flRange = daySources.day === 1 ? { from: 1, to: 5 } : { from: 91, to: 95 };
    const parsed = enemParseProva(provaText, sources.year, daySources.day, keys, { skipFl, flRange });

    const run = enemRunFile(`${tag}_prova.pdf`, sources.year, parsed.questions, parsed.rejected);
    return { rows: run.rows, reports: [run.report] };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.error("ExamBank ingest", `${tag} FAILED — ${message}`);
    return {
      rows: [],
      reports: [{ file: `${tag}_prova.pdf`, blocksSeen: 0, accepted: 0, rejected: { download: 1 } }],
      error: message,
    };
  }
}

// ─── DB writes ───────────────────────────────────────────────────────────────

/** Idempotent insert — MongoDB has no createMany skipDuplicates, so pre-filter. */
async function enemInsertQuestions(rows: EnemRow[]): Promise<{ inserted: number; skipped: number }> {
  const unique = new Map<string, EnemRow>();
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

/** Catalog row; years derived from the rows actually in the DB. */
async function enemUpsertExamRow(): Promise<{ years: string[]; rowCount: number }> {
  const yearRows = await prisma.examBankQuestion.findMany({
    where: { examSlug: EXAM_SLUG },
    select: { year: true },
    distinct: ["year"],
  });
  const years = yearRows
    .map((row) => row.year)
    .filter((year): year is string => Boolean(year))
    .sort();

  const subjectsJson = SUBJECTS as unknown as Prisma.InputJsonValue;
  await prisma.examBankExam.upsert({
    where: { slug: EXAM_SLUG },
    update: { subjects: subjectsJson, years, source: SOURCE_ID, license: LICENSE, isActive: true },
    create: {
      slug: EXAM_SLUG,
      name: "ENEM (Exame Nacional do Ensino Médio)",
      category: "undergraduate",
      region: "BR",
      subjects: subjectsJson,
      years,
      source: SOURCE_ID,
      license: LICENSE,
      isActive: true,
    },
  });

  const rowCount = await prisma.examBankQuestion.count({ where: { examSlug: EXAM_SLUG } });
  return { years, rowCount };
}

// ─── Orchestration ───────────────────────────────────────────────────────────

async function main(): Promise<void> {
  log.service("ExamBank ingest", "ENEM (INEP provas + gabaritos) → exam bank (br-enem / gov-open-data)");
  assertSourceAllowed(SOURCE_ID); // license gate before any write
  await mkdir(CACHE_DIR, { recursive: true });

  const failures: { source: string; error: string }[] = [];
  const allRows: EnemRow[] = [];
  const reports: EnemFileReport[] = [];

  // Deliberately SEQUENTIAL: booklets reach ~15 MB and pdf.js peak memory
  // per extraction is several times that — parallel extraction OOMs the
  // process (verified during development). One file at a time, buffer
  // released by PDFParse.destroy() in the finally block.
  for (const sources of ENEM_SOURCES) {
    for (const daySources of [sources.d1, sources.d2]) {
      const result = await enemProcessDay(sources, daySources);
      allRows.push(...result.rows);
      reports.push(...result.reports);
      if (result.error) failures.push({ source: `${sources.year}-D${daySources.day}`, error: result.error });
    }
  }

  // ── encoding-verification sample (accents must be intact pre-insert) ──
  const sample = allRows.find((row) => row.question.includes("Ciências"));
  const accentRows = allRows.filter((row) => PT_ACCENTS.test(row.question)).length;
  log.info(
    "ExamBank ingest",
    `encoding check — ${accentRows}/${allRows.length} accepted rows carry Portuguese accents; sample: ${
      sample ? JSON.stringify(sample.question.slice(0, 120)) : "(none)"
    }`
  );

  // ── per-file acceptance log ──
  for (const report of reports) {
    const rate = report.blocksSeen > 0 ? `${Math.round((report.accepted / report.blocksSeen) * 100)}%` : "n/a";
    const reasons = Object.entries(report.rejected)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([reason, count]) => `${reason}:${count}`)
      .join(" ");
    log.info(
      "ExamBank ingest",
      `${report.file} — ${report.accepted}/${report.blocksSeen} (${rate})${reasons ? ` ${reasons}` : ""}`
    );
  }

  // ── insert ──
  let inserted = 0;
  let skipped = 0;
  if (allRows.length > 0) {
    ({ inserted, skipped } = await enemInsertQuestions(allRows));
    log.database(
      "ExamBank ingest",
      `questions inserted=${inserted} skipped(dup hash)=${skipped} of ${allRows.length} accepted`
    );
  } else {
    log.warn("ExamBank ingest", "no rows accepted from any source — nothing inserted");
  }

  // ── catalog row + final coverage tables from the DB ──
  const { years, rowCount } = await enemUpsertExamRow();
  const bySubject = await prisma.examBankQuestion.groupBy({
    by: ["subjectId"],
    where: { examSlug: EXAM_SLUG },
    _count: { _all: true },
  });
  const byYear = await prisma.examBankQuestion.groupBy({
    by: ["year"],
    where: { examSlug: EXAM_SLUG },
    _count: { _all: true },
  });

  // ALL writes done → drop the 5-minute catalog count cache (bankService).
  invalidateExamBankCache();

  log.success("ExamBank ingest", {
    summary: EXAM_SLUG,
    sourcesFailed: failures.map((failure) => failure.source),
    accepted: allRows.length,
    inserted,
    skippedDuplicates: skipped,
    totalBankQuestions: rowCount,
    years,
    perSubject: Object.fromEntries(bySubject.map((row) => [row.subjectId ?? "(none)", row._count._all])),
    perYear: Object.fromEntries(byYear.map((row) => [row.year ?? "(null)", row._count._all])),
  });
}

// ─── CLI entry ───────────────────────────────────────────────────────────────

if (require.main === module) {
  main()
    .then(() => prisma.$disconnect())
    .catch(async (error) => {
      log.error("ExamBank ingest FAILED", error instanceof Error ? error.stack ?? error.message : error);
      await prisma.$disconnect().catch(() => undefined);
      process.exitCode = 1;
    });
}

export {
  ENEM_SOURCES,
  enemGateAndBuild,
  main as runEnemIngest,
};
export type { SubjectId };
