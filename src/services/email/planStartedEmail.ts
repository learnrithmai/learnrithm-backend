/**
 * "Plan started" transactional email.
 *
 * Fired NON-BLOCKING at every PAID-PLAN-START (RevenueCat initial purchase /
 * trial conversion, Paystack checkout charge, Polar first paid order) and at
 * community redemptions. One recipient per send, per event — this is
 * transactional mail, never bulk (domain deliverability rule).
 *
 * Transport: reuses the app's ZeptoMail SMTP path (src/utils/emailUtils.ts —
 * the same sendEmail/createEmailTemplate pair the verification, welcome and
 * subscription mail use) so the From address, the deliverability send gate
 * (emailGate.ts), bounce suppression and the RFC-8058 unsubscribe headers all
 * apply unchanged. Sent as kind "essential" — a purchase confirmation is a
 * receipt, the category the gate explicitly allows through during
 * essential-only recovery mode.
 *
 * Safety contract for callers (webhooks fire us with `.catch(() => {})`):
 *   - NEVER throws into the caller — every failure is caught and logged.
 *   - No-ops with a logger.info when the SMTP transport is not configured
 *     (mirrors nodemailConfig's `test_smtp_password` = unconfigured sentinel;
 *     development still proceeds because emailUtils simulates sends there).
 */

import { ENV } from "@/validations/envSchema";
import logger from "@/utils/chalkLogger";
import { format } from "date-fns";
import { createEmailTemplate, sendEmail } from "@/utils/emailUtils";

/** Unconfigured-password sentinel — the zod env schema default. */
const UNCONFIGURED_SMTP_PASSWORD = "test_smtp_password";

/**
 * True when a real SMTP transport is configured. Mirrors the credential check
 * in nodemailConfig: the schema-default password means "no real transport".
 * Development is exempt — emailUtils simulates sends there and logs them, so
 * the flow stays testable locally.
 */
function isEmailTransportConfigured(): boolean {
  const password = ENV.EMAIL_SMTP_PASSWORD;
  if (password && password !== UNCONFIGURED_SMTP_PASSWORD) return true;
  const env =
    (typeof process !== "undefined" && process?.env?.NODE_ENV) ||
    (ENV as { NODE_ENV?: string }).NODE_ENV;
  return env === "development";
}

/** Minimal HTML escaping for user/provider-provided strings we interpolate. */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export async function sendPlanStartedEmail(opts: {
  userId: string;
  email: string;
  name?: string | null;
  planLabel: "weekly" | "monthly" | "yearly" | string;
  planEndsAt: Date;
  source: "community" | "revenuecat" | "paystack" | "polar";
  communityName?: string | null;
}): Promise<void> {
  try {
    if (!opts?.email) {
      logger.warn(
        `[PLAN-STARTED EMAIL] No recipient email for user ${opts?.userId ?? "?"} — skipping`,
      );
      return;
    }

    if (!isEmailTransportConfigured()) {
      logger.info(
        `[PLAN-STARTED EMAIL] Email transport not configured — skipping plan-started email to ${opts.email} (user ${opts.userId}, source ${opts.source})`,
      );
      return;
    }

    const firstName = (opts.name || "").trim();
    const greeting = firstName ? `Hey ${escapeHtml(firstName)},` : "Hey there,";

    const planLabelText = escapeHtml(String(opts.planLabel));
    const viaCommunity =
      opts.source === "community" && opts.communityName
        ? ` via the ${escapeHtml(opts.communityName)} community`
        : "";
    const subject = `You're on the ${planLabelText} plan 🎉${
      opts.source === "community" && opts.communityName
        ? ` via ${escapeHtml(opts.communityName)}`
        : ""
    }`;

    // e.g. "November 4, 2027"
    const endsLabel = format(opts.planEndsAt, "MMMM d, yyyy");
    const dashboardUrl = `${ENV.CLIENT_URL}/dashboard`;

    const communityLine =
      opts.source === "community" && opts.communityName
        ? `<p>Your Pro access was activated through the ${escapeHtml(
            opts.communityName,
          )} community partnership — welcome aboard!</p>`
        : "";

    const content = `
      <div class="minimalistic">
        <h1>You're on the ${planLabelText} plan!</h1>

        <p>${greeting}</p>

        <p>It's Peter here, Founder and CEO of Learnrithm AI. I just wanted to say thank you${viaCommunity} — your ${planLabelText} plan is now active, and everything in Pro is unlocked for you: unlimited AI teaching, every study mode, exam prep and more.</p>

        ${communityLine}

        <p>Your plan details:</p>
        <div class="details">
          <p><strong>Plan:</strong> ${planLabelText}</p>
          <p><strong>Pro access runs until:</strong> ${endsLabel}</p>
        </div>

        <div style="text-align: center; margin: 30px 0;">
          <a href="${dashboardUrl}" class="button">Start Learning</a>
        </div>

        <p>You can manage or cancel your plan anytime from your dashboard — no hoops, no emails to write. If anything feels off, just hit reply; this comes straight to me.</p>

        <div class="signature">
          <p>Warmly,</p>
          <p>Peter</p>
          <p>Founder &amp; CEO, Learnrithm AI</p>
        </div>
      </div>
    `;

    const mailOptions = {
      from: '"Learnrithm AI" <noreply@learnrithm.com>',
      to: opts.email,
      subject,
      html: createEmailTemplate(content),
    };

    await sendEmail(mailOptions, { kind: "essential" });
    logger.info(
      `[PLAN-STARTED EMAIL] Plan-started email sent to ${opts.email} (user ${opts.userId}, source ${opts.source}, plan ${opts.planLabel})`,
    );
  } catch (error) {
    // Never throw into the caller — webhook flows fire this with .catch(() => {}).
    logger.error(
      `[PLAN-STARTED EMAIL] Failed to send plan-started email to ${opts?.email ?? "?"}:`,
      error instanceof Error ? error.message : String(error),
    );
  }
}

// Kept from the stub so existing default-import call sites keep working.
export default sendPlanStartedEmail;
