/**
 * Incidents API for an automated fixer + harmless test hooks.
 * Mounted at /api/v2/internal/monitor. Every route requires the
 * MONITOR_API_KEY secret in `x-monitor-key` (constant-time compare) and
 * answers 404 when the key is unset or wrong. The Worker forwards only
 * requests that already carry the right key.
 */
import { Router, Request, Response, NextFunction } from 'express';
import { timingSafeEqual } from 'crypto';
import { escapeHtml } from '@/services/telegramBot';
import { incidentStore } from '@/services/monitoring/context';
import { componentIncidents } from '@/services/monitoring';
import { RateLimiter } from '@/services/monitoring/alertCore';
import { sendAlertAsync } from '@/services/monitoring/alerts';
import { sendTelegramMessage } from '@/services/telegramBot';
import { buildAiUsageReportText } from '@/services/aiUsage/usageReport';

export const MONITOR_KEY_HEADER = 'x-monitor-key';

export function monitorKeyValid(got: string | undefined, expected: string | undefined): boolean {
  if (!expected || !got) return false;
  const a = Buffer.from(got);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function requireMonitorKey(req: Request, res: Response, next: NextFunction): void {
  if (monitorKeyValid(req.get(MONITOR_KEY_HEADER), process.env.MONITOR_API_KEY)) return next();
  res.status(404).json({ error: 'Not found' });
}

const notifyLimiter = new RateLimiter(10, 60 * 60_000);
const router = Router();

/**
 * On-demand AI usage report: builds the report for ?period=today|daily|
 * weekly|monthly|yearly, sends it to the founder Telegram chat (unless
 * ?send=0) and returns its text. Counts only — no prompts or user data.
 */
router.post('/ai-usage/report', requireMonitorKey, async (req: Request, res: Response) => {
  const period = String(req.query.period ?? 'today');
  try {
    const text = await buildAiUsageReportText(period);
    if (text === null) {
      res.status(400).json({ error: 'period must be today, daily, weekly, monthly or yearly' });
      return;
    }
    const send = String(req.query.send ?? '1') !== '0';
    const sent = send ? (await sendTelegramMessage(text.slice(0, 4000))).sent : false;
    res.status(200).json({ period, sent, text });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'failed' });
  }
});

router.get('/incidents', requireMonitorKey, (req: Request, res: Response) => {
  const raw = String(req.query.status ?? 'open');
  const status = raw === 'persistent' || raw === 'all' ? raw : 'open';
  const now = Date.now();
  const list = [...componentIncidents(now), ...incidentStore.list(status, now)].filter(
    (i) => status !== 'persistent' || i.persistent,
  );
  res.status(200).json({ status, count: list.length, incidents: list });
});

/** Which optional integrations have their secrets set — presence only, never values. */
router.get('/config', requireMonitorKey, (_req: Request, res: Response) => {
  const has = (name: string) => Boolean(process.env[name]?.trim());
  res.status(200).json({
    cartesia: has('CARTESIA_API_KEY'),
    anam: has('ANAM_API_KEY'),
    model: has('OPENAI_API_KEY'),
  });
});

router.get('/incidents/:id', requireMonitorKey, (req: Request, res: Response) => {
  const inc = incidentStore.incidents.get(req.params.id);
  if (!inc) {
    res.status(404).json({ error: 'No such incident' });
    return;
  }
  res.status(200).json(inc);
});

router.post('/incidents/:id/note', requireMonitorKey, (req: Request, res: Response) => {
  const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
  if (!text) {
    res.status(400).json({ error: 'text is required' });
    return;
  }
  const inc = incidentStore.note(req.params.id, text);
  if (!inc) {
    res.status(404).json({ error: 'No such incident' });
    return;
  }
  res.status(200).json({ ok: true, notes: inc.notes });
});

router.post('/notify', requireMonitorKey, async (req: Request, res: Response) => {
  const text = typeof req.body?.text === 'string' ? req.body.text.trim().slice(0, 1500) : '';
  if (!text) {
    res.status(400).json({ error: 'text is required' });
    return;
  }
  if (!notifyLimiter.allow(Date.now())) {
    res.status(429).json({ error: 'notify rate limit (10/hour)' });
    return;
  }
  const sent = await sendAlertAsync(`🤖 <b>Fixer</b>\n${escapeHtml(text)}`);
  res.status(200).json({ ok: true, sent });
});

/** Deliberate failure: verifies the 5xx alert, incident record and X-Request-Id end to end. */
router.post('/test-error', requireMonitorKey, () => {
  const err = new Error('Monitor test error (deliberate, safe to ignore)');
  err.name = 'MonitorTestError';
  throw err;
});

export default router;
