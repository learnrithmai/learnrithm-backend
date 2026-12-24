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
import { withHeartbeat } from '@/services/monitoring/heartbeats';
import { setWorkerSnapshot, hydrateIncidents, WorkerSnapshot } from '@/services/monitoring';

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
  const result = await withHeartbeat('streak-sweep', () => runStreakAtRiskSweep());
  res.status(200).json({ success: true, ...result });
});

router.post('/cron/engine-tick', async (_req: Request, res: Response) => {
  const receipts = await withHeartbeat('engine-tick', async () => {
    await runEngineTick();
    return processReceipts();
  });
  res.status(200).json({ success: true, receipts });
});

/**
 * The Worker's outside watcher reports its probe + Cloudflare analytics state
 * here every cron run (read by the Telegram /status command). The reply
 * carries the /mute deadline so the Worker honours mute too.
 */
router.post('/monitor/snapshot', (req: Request, res: Response) => {
  const body = req.body as Partial<WorkerSnapshot> | undefined;
  if (!body || !Array.isArray(body.components)) {
    res.status(400).json({ error: 'bad snapshot' });
    return;
  }
  res.status(200).json(setWorkerSnapshot({ ...body, at: Date.now() } as WorkerSnapshot));
});

/** After a container restart the DO sends back its persisted incidents. */
router.post('/monitor/hydrate', (req: Request, res: Response) => {
  const list = Array.isArray(req.body?.incidents) ? req.body.incidents : [];
  res.status(200).json({ ok: true, hydrated: hydrateIncidents(list) });
});

export default router;
