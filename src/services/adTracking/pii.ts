// src/services/adTracking/pii.ts
/**
 * Shared PII normalization + hashing for ad-platform Conversion APIs.
 *
 * Both TikTok Events API 2.0 and Meta CAPI require SHA-256 hashing of
 * user identifiers, but each field has its own normalization rule:
 *  - email: trim + lowercase
 *  - phone: E.164 (e.g. "+12133734253") — NOT lowercase/trim
 *  - external_id: trim (case preserved; caller IDs are case-sensitive)
 * Hashing an un-normalized value produces a hash the platform can never
 * match, silently killing attribution.
 */
import crypto from 'crypto';

const sha256 = (value: string): string =>
  crypto.createHash('sha256').update(value).digest('hex');

/**
 * Best-effort E.164 normalization.
 * - Strips spaces, dashes, dots, parens.
 * - Keeps a leading "+".
 * - 10 plain digits are treated as US → "+1" prefix.
 * - Anything that isn't 11–15 digits (with optional leading +) is dropped
 *   (returns undefined) rather than hashed into garbage.
 */
export function normalizePhoneE164(raw: string | undefined | null): string | undefined {
  if (!raw) return undefined;
  const stripped = raw.replace(/[\s().-]/g, '');
  const hasPlus = stripped.startsWith('+');
  const digits = stripped.replace(/\+/g, '');
  if (!/^\d+$/.test(digits)) return undefined;
  let e164: string;
  if (hasPlus) {
    e164 = `+${digits}`;
  } else if (digits.length === 10) {
    e164 = `+1${digits}`; // assume US
  } else if (digits.length === 11 && digits.startsWith('1')) {
    e164 = `+${digits}`;
  } else {
    return undefined;
  }
  // E.164: max 15 digits after the +
  if (e164.length - 1 > 15 || e164.length - 1 < 11) return undefined;
  return e164;
}

/** SHA-256 of trimmed+lowercased email; undefined stays undefined. */
export function hashEmail(email: string | undefined | null): string | undefined {
  if (!email) return undefined;
  return sha256(email.trim().toLowerCase());
}

/** SHA-256 of E.164-normalized phone; unparseable input → undefined (dropped). */
export function hashPhone(phone: string | undefined | null): string | undefined {
  const e164 = normalizePhoneE164(phone);
  return e164 ? sha256(e164) : undefined;
}

/** SHA-256 of trimmed external id (case preserved). */
export function hashExternalId(id: string | undefined | null): string | undefined {
  if (!id) return undefined;
  return sha256(id.trim());
}
