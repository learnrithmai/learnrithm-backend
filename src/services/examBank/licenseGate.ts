/**
 * Exam Bank license gate — the allowlist that decides which datasets may
 * write question rows (spec: docs/EXAM_BANK_INTEGRATION_PLAN.md §2 rule).
 *
 * RULE: only allowlisted sources may write to the prod exam bank. Adding a
 * source requires an explicit license check first — the plan's posture is
 * Apache-2.0 + government-open-data ship by default; board-copyrighted PDFs
 * ( Regents-style "released but copyrighted" material ) need counsel
 * sign-off before their source id appears here.
 */

export const ALLOWED_SOURCES: Record<string, string> = {
  "nysed-regents": "us-state-released",
  "moex-tw": "gov-open-data",
  "hf-exams-v": "apache-2.0",
  "hf-medmcqa": "apache-2.0",
  "hf-aqua-rat": "apache-2.0",
  // Peter-approved 2026-09-21: past-question archives + official free practice
  // PDFs (see plan §2). Nigerian board questions are freely circulated by
  // every prep platform; SAT/ACT/TOEFL/IELTS PDFs are the boards' own free
  // practice releases.
  "ng-jamb": "ng-circulated",
  "ng-waec": "ng-circulated",
  "ng-neco": "ng-circulated",
  "ng-postutme": "ng-circulated",
  "us-sat": "official-free-practice",
  "us-act": "official-free-practice",
  "toefl-ets": "official-free-practice",
  "ielts-official": "official-free-practice",
  // Peter-approved 2026-09-21 (market-expansion batch): NTA/CBSE/UPSC publish
  // PYQs officially; INEP (ENEM) publishes provas+gabaritos openly; GATE via
  // the open HF archive; KCSE via the Kenyan prep ecosystem.
  "in-nta": "official-pyq",
  "in-cbse": "official-pyq",
  "in-upsc": "official-pyq",
  "in-gate": "official-pyq",
  "ke-kcse": "ke-circulated",
  "br-enem": "gov-open-data",
};

/**
 * Throws if `source` is not on the allowlist. Ingest entry points call this
 * BEFORE any DB write so an unlicensed dataset can never land rows.
 */
export function assertSourceAllowed(source: string): void {
  if (!(source in ALLOWED_SOURCES)) {
    throw new Error(
      `Source "${source}" is not allowlisted for exam-bank ingestion. ` +
        `Allowed sources: ${Object.keys(ALLOWED_SOURCES).join(", ")}. ` +
        "Adding a source requires a license review — see docs/EXAM_BANK_INTEGRATION_PLAN.md §2."
    );
  }
}
