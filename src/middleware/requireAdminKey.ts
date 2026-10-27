/**
 * Admin-key guard for admin-shaped, server-to-server routes.
 *
 * Compares the `x-admin-key` header against JWT_SECRET (the server's own
 * secret — NOT a public value; there is no user-role model in this repo, so
 * this header gate IS the admin control).
 *
 * Extracted verbatim from src/routes/api/v2/admin.ts during the dd
 * remediation so every admin-shaped route shares one implementation: the
 * inactive-user email triggers and the analytics/report routes had shipped
 * with no guard at all.
 */
import { Request, Response, NextFunction } from 'express';
import { ENV } from '@/validations/envSchema';

export function requireAdminKey(req: Request, res: Response, next: NextFunction): void {
  const key = (req.headers['x-admin-key'] as string | undefined) ?? '';
  if (!ENV.JWT_SECRET || key !== ENV.JWT_SECRET) {
    res.status(403).json({ success: false, error: 'Forbidden' });
    return;
  }
  next();
}

export default requireAdminKey;
