/**
 * IANA timezone validation.
 *
 * The mobile app sends its zone (e.g. "Africa/Lagos") on every push-token
 * registration. Anything we store is later fed to Intl.DateTimeFormat by the
 * streak/engine local-hour logic, where an invalid zone throws — so only a
 * zone Intl accepts is ever persisted.
 */

const MAX_TZ_LENGTH = 64;

/**
 * Return the canonical zone name when `value` is a valid IANA timezone, else
 * null. Accepts "UTC" / "Etc/*" aliases (Intl does). Rejects offsets like
 * "+01:00" and free text.
 */
export function normalizeTimezone(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const tz = value.trim();
  if (tz === '' || tz.length > MAX_TZ_LENGTH) return null;
  // IANA names are letters, digits, "/", "_", "-", "+" (Etc/GMT+1).
  if (!/^[A-Za-z][A-Za-z0-9_+\-/]*$/.test(tz)) return null;
  try {
    const resolved = new Intl.DateTimeFormat('en-US', { timeZone: tz }).resolvedOptions()
      .timeZone;
    return resolved || tz;
  } catch {
    return null;
  }
}

export function isValidTimezone(value: unknown): boolean {
  return normalizeTimezone(value) !== null;
}
