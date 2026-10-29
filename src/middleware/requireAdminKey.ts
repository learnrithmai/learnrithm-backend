/**
 * Admin-key guard for admin-shaped, server-to-server routes.
 *
 * SECURITY (dd remediation): this used to compare the `x-admin-key` header
 * against JWT_SECRET, making the session-signing secret double as the admin
 * key (and the frontend session-HMAC key — see FRONTEND_HMAC_KEY). It now
 * prefers a dedicated ADMIN_API_KEY; JWT_SECRET remains the fallback ONLY
 * outside production, so dev/test deployments keep working before the new
 * var is provisioned while a production deployment that only sets
 * JWT_SECRET fails closed (a leaked session secret can no longer be
 * replayed as the admin key).
 *
 * There is no user-role model in this repo, so this header gate IS the
 * admin control. Extracted verbatim from src/routes/api/v2/admin.ts during
 * the dd remediation so every admin-shaped route shares one implementation.
 */
import { Request, Response, NextFunction } from 'express';
import { timingSafeEqual } from 'crypto';
import { ENV } from '@/validations/envSchema';

/**
 * Effective admin secret: ADMIN_API_KEY when set, else JWT_SECRET outside
 * production, else undefined (→ always reject).
 */
export function resolveAdminSecret(): string | undefined {
  const explicit = process.env.ADMIN_API_KEY || ENV.ADMIN_API_KEY;
  if (explicit) return explicit;
  if (process.env.NODE_ENV !== 'production') return ENV.JWT_SECRET;
  return undefined;
}

/** Constant-time comparison for equal-length ASCII secrets. */
function keysMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length === 0 || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function requireAdminKey(req: Request, res: Response, next: NextFunction): void {
  const key = (req.headers['x-admin-key'] as string | undefined) ?? '';
  const expected = resolveAdminSecret();
  if (!expected || !keysMatch(key, expected)) {
    res.status(403).json({ success: false, error: 'Forbidden' });
    return;
  }
  next();
}

export default requireAdminKey;
