/**
 * Email send gate — deliverability recovery switch.
 *
 * CONTEXT (2026-10): two unsolicited bulk sends (a Zoho Mail webmail blast +
 * a curl ZeptoMail blast to schools) drove learnrithm.com to a 1.96%
 * user-reported spam rate on Oct 21 — 6.5x Google's 0.3% limit — and Gmail
 * now spam-folders the whole domain. Until reputation recovers (~2-4 weeks
 * of clean days), only ESSENTIAL transactional email may send:
 *
 *   kind "essential" — verification, password reset, receipts, data export
 *   kind "internal"  — reports to team-owned inboxes (zero user exposure)
 *   kind "standard"  — everything else (Jerry/teacher-pool mail, assignment
 *                      and course-creation emails, re-engagement, partner
 *                      reports, parent emails) → SUPPRESSED
 *
 * Suppressed sends return a fake-success info so caller flows keep running
 * unchanged — push notifications remain the delivery channel for that
 * content (notification engine).
 *
 * THE SWITCH: EMAIL_ESSENTIAL_ONLY
 *   unset / "true"  → essential-only (current default during recovery)
 *   "false"         → all email resumes
 * Flip it via env + container restart; no redeploy needed.
 */

export type EmailKind = "essential" | "standard" | "internal";

export interface SendDecision {
  allow: boolean;
  reason: string; // "" when allowed
}

/** Live env read — flipping EMAIL_ESSENTIAL_ONLY takes effect on restart. */
export function isEssentialOnlyMode(): boolean {
  return process.env.EMAIL_ESSENTIAL_ONLY !== "false";
}

/**
 * Single source of truth for whether a send may leave the building.
 * Order matters: bounce/complaint suppression always wins (never mail a
 * dead/spam-reporting address), unsubscribe blocks non-essential only
 * (password resets still deliver), then the essential-only mode switch.
 */
export function evaluateSend(
  kind: EmailKind,
  opts: { hardSuppressed: boolean; unsubscribed: boolean; essentialOnly: boolean },
): SendDecision {
  if (opts.hardSuppressed) {
    return { allow: false, reason: "suppressed (bounce/complaint history)" };
  }
  if (opts.unsubscribed && kind !== "essential") {
    return { allow: false, reason: "recipient unsubscribed" };
  }
  if (opts.essentialOnly && kind === "standard") {
    return {
      allow: false,
      reason: "essential-only mode (deliverability recovery) — content ships via push notification instead",
    };
  }
  return { allow: true, reason: "" };
}
