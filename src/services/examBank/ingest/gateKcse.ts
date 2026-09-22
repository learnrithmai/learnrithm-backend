/**
 * GATE (India) + KCSE (Kenya) ingester entry — market-expansion batch
 * (spec: docs/EXAM_BANK_INTEGRATION_PLAN.md §2, source ids `in-gate`
 * license `official-pyq` and `ke-kcse` license `ke-circulated`).
 *
 * GATE → gateKcseGate.ts: official 2021–2025 papers + structured answer keys
 * from the HuggingFace raw-PDF archive (MCQs only; MSQ/NAT skipped+logged).
 *
 * KCSE → research verdict 2026-09-21: ZERO clean keyed sources found, so this
 * run deliberately ships no KCSE questions and does NOT create the 'kcse'
 * catalog row (same decision rule as the absent 'waec-gce' row in
 * nigeria.ts — an exam row with no questions misrepresents coverage).
 * Every candidate was actually fetched and inspected:
 *
 *   ❌ KCSE is not an MCQ exam. Extracted the real papers (teacher.co.ke
 *      "1996-2009 KCSE BIOLOGY" PDF, 122pp, text-layer verified): Biology P1
 *      and every other core paper is short-answer/structured/essay — there
 *      are NO lettered A–D objective sections anywhere in the KCSE format
 *      (unlike WAEC/NECO). Business-studies compilation: topical structured
 *      Q&A, same story.
 *   ❌ teacher.co.ke answer PDFs — the Biology ANSWERS file is a corrupt PDF
 *      ("Invalid PDF structure" in pdf-parse) and the rest are marking
 *      schemes for structured answers, not MCQ keys.
 *   ❌ easyelimu.com — SPA shell ("Please enable JavaScript"); no
 *      server-rendered questions.
 *   ❌ esomake.co.ke — exam pages are teaser-only; questions and answers sit
 *      behind an M-Pesa paywall.
 *   ❌ kenyaplex.com — paid PDF marketplace (KES 100/doc), preview only.
 *   ❌ kcserevision.com — topical pages are essay Q&A; real past papers sit
 *      behind a membership login.
 *   ❌ advance-africa.com Q&A pages — notes-style essay answers, no options.
 *   ❌ atikaschool.org — domain now parked on a merchandise store.
 *   ❌ freekcsepastpapers.com / shulefiti.co.ke / teacher.co.ke 2010+ —
 *      Doc/Drive downloads of papers+marking schemes (structured).
 *   ❌ schoolngr.com has no Kenyan pool (WAEC/NECO/JAMB only).
 * Per the integration rule (never insert without a key; do NOT scrape junk),
 * KCSE stays empty until KNEC or a prep platform publishes a free keyed
 * objective pool. The `ke-kcse` license-gate entry is already prepared for
 * that day — only this file needs a real source wired in.
 *
 * Run:  npx tsx --env-file .env.development.local src/services/examBank/ingest/gateKcse.ts
 * (a.k.a. npm run ingest:gate-kcse)
 */

import prisma from "@/config/db/prisma";
import log from "@/utils/chalkLogger";
import { invalidateExamBankCache } from "../bankService";
import { GATE_EXAM, gateDbBreakdown, runGateIngest } from "./gateKcseGate";

const KCSE_EXAM = {
  slug: "kcse",
  name: "KCSE (Kenya Certificate of Secondary Education)",
  category: "secondary",
  region: "KE",
  sourceId: "ke-kcse",
} as const;

const KCSE_RESEARCH_NOTE = [
  "KCSE has no clean keyed MCQ source (see file header for the full audit):",
  "the exam itself is structured/essay (no A-D objective sections — verified by",
  "extracting real papers), and every keyed prep platform is paywalled, JS-gated,",
  "dead or corrupt. Shipping 0 KCSE questions; NOT creating the 'kcse' exam row",
  "(same rule as nigeria.ts 'waec-gce'). No junk scraped.",
].join(" ");

async function main(): Promise<void> {
  log.service("ExamBank ingest", "GATE (India) + KCSE (Kenya) → exam bank");

  // ── GATE ──
  const report = await runGateIngest();

  const reasons = Object.entries(report.rejected)
    .sort((a, b) => b[1] - a[1])
    .map(([reason, count]) => `${reason}:${count}`)
    .join(" ");
  const skipped = Object.entries(report.papersSkipped)
    .sort((a, b) => b[1] - a[1])
    .map(([reason, count]) => `${reason}:${count}`)
    .join(" ");

  log.success("ExamBank ingest", {
    exam: GATE_EXAM.slug,
    source: GATE_EXAM.sourceId,
    keyPaperJoins: report.papersWithKeys,
    papersProcessed: report.papersProcessed,
    keyRowsSplit: report.keyRows, // { mcq, msq, nat, mta }
    blocksParsed: report.blocksParsed,
    acceptedMcqs: report.accepted,
    inserted: report.inserted,
    duplicatesSkipped: report.skippedDuplicates,
    totalInBank: report.totalInBank,
  });
  if (reasons) log.info("ExamBank ingest", `  rejections — ${reasons}`);
  if (skipped) log.info("ExamBank ingest", `  papers skipped — ${skipped}`);

  log.service("ExamBank ingest", "── gate per-subject × per-year DB counts ──");
  const grouped = await gateDbBreakdown();
  const bySubject = new Map<string, string[]>();
  for (const group of grouped) {
    const key = group.subjectId ?? "(none)";
    const list = bySubject.get(key) ?? [];
    list.push(`${group.year ?? "n/a"}:${group.count}`);
    bySubject.set(key, list);
  }
  for (const [subjectId, yearCounts] of [...bySubject.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    log.info("ExamBank ingest", `  gate/${subjectId} — ${yearCounts.join(" ")}`);
  }

  // ── KCSE ──
  const kcseRows = await prisma.examBankQuestion.count({ where: { examSlug: KCSE_EXAM.slug } });
  if (kcseRows > 0) {
    // Defensive: questions exist from some earlier/parallel run — keep the
    // catalog row in sync instead of silently diverging.
    const years = (
      await prisma.examBankQuestion.findMany({ where: { examSlug: KCSE_EXAM.slug }, select: { year: true } })
    )
      .map((row) => row.year)
      .filter((year): year is string => Boolean(year));
    await prisma.examBankExam.upsert({
      where: { slug: KCSE_EXAM.slug },
      update: { years: [...new Set(years)].sort(), source: KCSE_EXAM.sourceId, license: "ke-circulated", isActive: true },
      create: {
        slug: KCSE_EXAM.slug,
        name: KCSE_EXAM.name,
        category: KCSE_EXAM.category,
        region: KCSE_EXAM.region,
        subjects: [],
        years: [...new Set(years)].sort(),
        source: KCSE_EXAM.sourceId,
        license: "ke-circulated",
        isActive: true,
      },
    });
    log.success("ExamBank ingest", { exam: KCSE_EXAM.slug, totalInBank: kcseRows });
  } else {
    log.warn("ExamBank ingest", KCSE_RESEARCH_NOTE);
  }

  // ALL writes done → drop the 5-minute catalog count cache (bankService).
  invalidateExamBankCache();

  log.success("ExamBank ingest", {
    summary: "gate-kcse",
    gateInserted: report.inserted,
    gateTotalInBank: report.totalInBank,
    kcseQuestions: kcseRows,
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

export { main as runGateKcseIngest, KCSE_EXAM };
