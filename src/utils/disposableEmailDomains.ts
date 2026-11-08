/**
 * Blocked email domains for sign-up.
 *
 * Used by BOTH /auth/validate-signup-email (UI pre-check) AND /auth/register
 * (authoritative enforcement) — the pre-check alone is bypassable by any
 * scripted registration hitting /auth/register directly.
 *
 * fldubai.com added 2026-11-07: scripted "RE Tester" signups (generated
 * lrn<hex>@fldubai.com addresses, 6 accounts in one hour) — each one fires a
 * welcome email at a dead inbox, which bounces and erodes ZeptoMail domain
 * reputation.
 */
export const DISPOSABLE_EMAIL_DOMAINS = new Set([
  "mailinator.com", "tempmail.com", "10minutemail.com", "guerrillamail.com",
  "sharklasers.com", "grr.la", "getairmail.com", "yopmail.com", "dispostable.com",
  "tempmail.net", "temp-mail.org", "fakeinbox.com", "mailnesia.com", "tempmailaddress.com",
  "getnada.com", "wegwerfmail.de", "trashmail.com", "emailondeck.com", "eelmail.com",
  "temp-mail.io", "mailinator.net", "mailinator.org", "guerrillamailblock.com", "burnermail.io",
  "fldubai.com",
]);

/** True when the email's domain is on the sign-up blocklist. */
export function isBlockedEmailDomain(email: string): boolean {
  const domain = email.split("@")[1]?.toLowerCase().trim();
  return !!domain && DISPOSABLE_EMAIL_DOMAINS.has(domain);
}
