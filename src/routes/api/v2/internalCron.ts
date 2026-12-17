/**
 * Internal cron endpoints, called by the Cloudflare Worker's scheduled()
 * handler (cloudflare/worker.ts) so the streak sweep and notification engine
 * run even when the container restarted or node-cron missed a tick.
 *
 * Auth:
 *   - When BACKEND_INTERNAL_SECRET is set in the container env, the request
 *     must carry `x-internal-secret: <secret>` (constant-time compare).
 *   - When it is not set, the request must carry `x-internal-cron: 1`; the
 *     Worker rejects every PUBLIC request to /api/v2/internal/*, so only its
 *     own scheduled() handler (which talks to the container directly through
 *     the Durable Object binding) can reach these routes.
 *
 * Both jobs are idempotent (in-flight latches + NotificationLog idempotency
 * keys), so running them alongside node-cron is safe.
 */
import { Router, Request, Response, NextFunction } from 'express';
import { timingSafeEqual } from 'crypto';
import { runStreakAtRiskSweep } from '@/services/scheduler/streakReminderService';
import { runEngineTick } from '@/services/notifications/scheduler';
import { processReceipts } from '@/services/notifications/sender';

export const INTERNAL_SECRET_HEADER = 'x-internal-secret';
export const INTERNAL_CRON_HEADER = 'x-internal-cron';

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export function requireInternalCron(req: Request, res: Response, next: NextFunction): void {
  const secret = process.env.BACKEND_INTERNAL_SECRET;
  if (secret) {
    const got = req.get(INTERNAL_SECRET_HEADER) || '';
    if (got && safeEqual(got, secret)) return next();
  } else if (req.get(INTERNAL_CRON_HEADER) === '1') {
    return next();
  }
  res.status(404).json({ error: 'Not found' });
}

const router = Router();
router.use(requireInternalCron);

router.post('/cron/streak-sweep', async (_req: Request, res: Response) => {
  const result = await runStreakAtRiskSweep();
  res.status(200).json({ success: true, ...result });
});

router.post('/cron/engine-tick', async (_req: Request, res: Response) => {
  await runEngineTick();
  const receipts = await processReceipts();
  res.status(200).json({ success: true, receipts });
});

export default router;
