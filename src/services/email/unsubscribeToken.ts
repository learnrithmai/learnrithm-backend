/**
 * Signed one-click unsubscribe tokens (RFC 8058).
 *
 * Token = first 32 hex chars of HMAC-SHA256(email, JWT_SECRET). The email
 * travels in the URL alongside the token; the endpoint re-computes the HMAC,
 * so nothing sensitive is embedded and any tampered pair fails verification.
 * No schema changes, no new env vars — JWT_SECRET already exists.
 */
import crypto from "crypto";
import { ENV } from "@/validations/envSchema";

export function makeUnsubToken(email: string): string {
  return crypto
    .createHmac("sha256", ENV.JWT_SECRET)
    .update(email.trim().toLowerCase())
    .digest("hex")
    .slice(0, 32);
}

export function verifyUnsubToken(email: string, token: string): boolean {
  if (!email || !token) return false;
  const expected = makeUnsubToken(email);
  const a = Buffer.from(expected);
  const b = Buffer.from(token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function unsubUrls(email: string): { oneClickUrl: string; linkUrl: string } {
  const normalized = email.trim().toLowerCase();
  const emailEnc = encodeURIComponent(normalized);
  const token = makeUnsubToken(normalized);
  const base = `${String(ENV.SERVER_URL).replace(/\/$/, "")}/api/v2/email/unsubscribe`;
  return {
    oneClickUrl: `${base}?email=${emailEnc}&token=${token}`, // POST — List-Unsubscribe-Post (one-click)
    linkUrl: `${base}?email=${emailEnc}&token=${token}&method=link`, // GET — visible footer link
  };
}

/** mailto fallback required by the List-Unsubscribe header spec. */
export const LIST_UNSUBSCRIBE_MAILTO = "<mailto:unsubscribe@learnrithm.com?subject=unsubscribe>";
