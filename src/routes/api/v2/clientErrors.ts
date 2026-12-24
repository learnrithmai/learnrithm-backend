/**
 * PUBLIC browser-error ingest for the web app: POST /api/v2/monitor/client-errors
 *
 * Mounted in server.ts BEFORE the global CORS / origin enforcement / per-IP
 * limiter / JSON parser: the web app sends with navigator.sendBeacon
 * (text/plain, no preflight) and fetch keepalive, and this route brings its
 * own CORS (web app origins only), 16KB body cap and rate limits
 * (services/monitoring/browserErrors.ts). It always answers 204 and never
 * throws — reporting must never cause errors of its own.
 */
import express, { Router, Request, Response, NextFunction } from 'express';
import { getClientIp } from '@/utils/clientIp';
import { ingestBrowserBatch, MAX_BODY_BYTES } from '@/services/monitoring/browserErrors';

export const CLIENT_ERRORS_PATH = '/api/v2/monitor/client-errors';

const PROD_ORIGINS = new Set(['https://learnrithm.com', 'https://www.learnrithm.com', 'https://app.learnrithm.com']);

export function allowedOrigin(origin: string | undefined, prod = process.env.NODE_ENV === 'production'): boolean {
  if (!origin) return false;
  if (PROD_ORIGINS.has(origin)) return true;
  return !prod && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}

function cors(req: Request, res: Response, next: NextFunction): void {
  try {
    const origin = req.get('origin');
    if (allowedOrigin(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin as string);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Access-Control-Max-Age', '86400');
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
  } catch {
    /* never throw */
  }
  next();
}

const router = Router();

router.options(CLIENT_ERRORS_PATH, cors);
router.post(
  CLIENT_ERRORS_PATH,
  cors,
  express.text({ type: () => true, limit: MAX_BODY_BYTES }),
  (req: Request, res: Response) => {
    try {
      const origin = req.get('origin');
      // Browsers always send Origin on cross-origin POSTs (beacon + fetch); require a web-app one.
      if (allowedOrigin(origin)) {
        ingestBrowserBatch(typeof req.body === 'string' ? req.body : '', { ip: getClientIp(req), ua: req.get('user-agent') });
      }
    } catch {
      /* never throw */
    }
    res.status(204).end();
  },
);

/** Body too large / unreadable: still a quiet 204. */
router.use(CLIENT_ERRORS_PATH, (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (!res.headersSent) res.status(204).end();
});

export default router;
