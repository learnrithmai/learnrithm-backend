/**
 * Email suppression list — bounce/complaint feedback from the ZeptoMail
 * webhook, stored as Notifier rows (no schema change):
 *   notifyType 'email_bounce_hard'    → permanent suppression
 *   notifyType 'email_spam_complaint' → permanent suppression
 *   notifyType 'email_bounce_soft'    → suppressed for SOFT_BOUNCE_WINDOW_DAYS
 *
 * sendEmail() checks isEmailSuppressed() before every send, so a bad address
 * costs us exactly one bounce — protecting domain reputation.
 */
import prisma from "@/config/db/prisma";
import logger from "@/utils/chalkLogger";

export const SUPPRESSION_TYPES = {
  hard: "email_bounce_hard",
  soft: "email_bounce_soft",
  complaint: "email_spam_complaint",
  unsub: "email_unsubscribed",
} as const;

const SOFT_BOUNCE_WINDOW_DAYS = 14;
const PERMANENT_TYPES = [SUPPRESSION_TYPES.hard, SUPPRESSION_TYPES.complaint];

export async function suppressEmail(
  email: string,
  kind: keyof typeof SUPPRESSION_TYPES,
  detail: string,
  userId?: string,
): Promise<void> {
  const normalized = email.trim().toLowerCase();
  if (!normalized) return;
  try {
    await prisma.notifier.create({
      data: {
        email: normalized,
        notify: new Date(),
        notifyType: SUPPRESSION_TYPES[kind],
        userId: userId ?? "",
      },
    });
    logger.warn("EmailSuppression", `${kind} bounce — suppressed ${normalized}: ${detail.slice(0, 120)}`);
  } catch (err) {
    logger.error("EmailSuppression", `failed to record suppression for ${normalized}: ${err instanceof Error ? err.message : err}`);
  }
}

/** True if we must NOT send to this address: hard-bounced / complained ever,
 *  or soft-bounced within the retry window. */
export async function isEmailSuppressed(email: string): Promise<boolean> {
  const normalized = email.trim().toLowerCase();
  if (!normalized) return false;
  try {
    const rows = await prisma.notifier.findMany({
      where: { email: normalized, notifyType: { in: [...PERMANENT_TYPES, SUPPRESSION_TYPES.soft] } },
      select: { notifyType: true, notify: true },
      orderBy: { notify: "desc" },
      take: 5,
    });
    if (rows.some((r) => PERMANENT_TYPES.includes(r.notifyType as any))) return true;
    const lastSoft = rows.find((r) => r.notifyType === SUPPRESSION_TYPES.soft);
    if (lastSoft) {
      const age = Date.now() - new Date(lastSoft.notify).getTime();
      if (age < SOFT_BOUNCE_WINDOW_DAYS * 86_400_000) return true;
    }
    return false;
  } catch (err) {
    // Never block mail because the suppression lookup failed
    logger.error("EmailSuppression", `suppression check failed for ${normalized}: ${err instanceof Error ? err.message : err}`);
    return false;
  }
}

/**
 * True if the recipient one-click-unsubscribed (RFC 8058) or used the footer
 * link. Blocks NON-essential mail only — account security mail (verification,
 * password reset) still delivers, per transactional-mail exception.
 */
export async function isEmailUnsubscribed(email: string): Promise<boolean> {
  const normalized = email.trim().toLowerCase();
  if (!normalized) return false;
  try {
    const n = await prisma.notifier.count({
      where: { email: normalized, notifyType: SUPPRESSION_TYPES.unsub },
    });
    return n > 0;
  } catch (err) {
    // Never block mail because the lookup failed
    logger.error("EmailSuppression", `unsub check failed for ${normalized}: ${err instanceof Error ? err.message : err}`);
    return false;
  }
}
