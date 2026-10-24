/**
 * KitBackfill — one-shot Mongo→Kit sync, run server-side so it doesn't depend
 * on any local machine (Peter, 2026-10-23). Triggered via the guarded admin
 * route; safe to re-run (Kit dedupes by email AND we skip existing subscribers).
 */
import prisma from '@/config/db/prisma';
import { ENV } from '@/validations/envSchema';
import { pinoLog as logger } from '@/config/logging/pinoConfig';

const FORM_ID = ENV.CONVERTKIT_FORM_ID;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CALL_GAP_MS = 500;

interface BackfillState {
  running: boolean;
  total: number;
  sent: number;
  failed: number;
  done: boolean;
  startedAt: string | null;
  finishedAt: string | null;
  lastError: string | null;
  /** First N failing emails — consistent 404s look like Kit-suppressed accounts. */
  failedEmails: string[];
}

const state: BackfillState = {
  running: false,
  total: 0,
  sent: 0,
  failed: 0,
  done: false,
  startedAt: null,
  finishedAt: null,
  lastError: null,
  failedEmails: [],
};

export function getKitBackfillStatus(): BackfillState {
  return { ...state };
}

async function kitExistingEmails(): Promise<Set<string>> {
  const set = new Set<string>();
  let after: string | undefined;
  for (let page = 0; page < 500; page++) {
    const url = new URL('https://api.kit.com/v4/subscribers');
    url.searchParams.set('limit', '100');
    if (after) url.searchParams.set('after', after);
    const r = await fetch(url, { headers: { 'X-Kit-Api-Key': ENV.CONVERTKIT_API_KEY } });
    if (!r.ok) throw new Error(`Kit list page ${page}: HTTP ${r.status}`);
    const d = (await r.json()) as { subscribers?: { id: string | number; email_address: string }[]; has_more?: boolean };
    for (const s of d.subscribers ?? []) set.add(String(s.email_address).toLowerCase());
    after = d.has_more ? String(d.subscribers?.[d.subscribers.length - 1]?.id ?? '') : undefined;
    if (!d.has_more || !after) break;
  }
  return set;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function addToForm(email: string, firstName: string): Promise<void> {
  const r = await fetch(`https://api.kit.com/v4/forms/${FORM_ID}/subscribers`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Kit-Api-Key': ENV.CONVERTKIT_API_KEY },
    body: JSON.stringify({ email_address: email, first_name: firstName }),
  });
  if (!r.ok) {
    const t = await r.text();
    if (/already/i.test(t)) return; // already on form = dedupe, fine
    throw new Error(`Kit form-add HTTP ${r.status}: ${t.slice(0, 120)}`);
  }
}

async function runBackfill(): Promise<void> {
  const t0 = Date.now();
  try {
    logger.info('[KitBackfill] listing existing Kit subscribers…');
    const existing = await kitExistingEmails();
    logger.info(`[KitBackfill] Kit already has ${existing.size} subscribers`);

    const users = await prisma.user.findMany({
      where: { archived: { not: true }, email: { not: '' } },
      select: { email: true, name: true },
    });
    const firstName = (n?: string | null) => (n ?? '').trim().split(/\s+/)[0] || '';
    const todo = (users as { email: string; name?: string | null }[])
      .map((u) => ({ email: String(u.email).trim().toLowerCase(), first: firstName(u.name) }))
      .filter((u) => EMAIL_RE.test(u.email) && !u.email.endsWith('@learnrithm.test'))
      .filter((u) => !existing.has(u.email));
    state.total = todo.length;
    logger.info(`[KitBackfill] mongo users: ${users.length} | to send: ${todo.length}`);

    for (const u of todo) {
      try {
        await addToForm(u.email, u.first);
        state.sent++;
        if (state.sent % 100 === 0) logger.info(`[KitBackfill] ${state.sent}/${todo.length}`);
      } catch (err) {
        state.failed++;
        state.lastError = err instanceof Error ? err.message.slice(0, 160) : String(err);
        if (state.failedEmails.length < 2000) state.failedEmails.push(u.email);
        logger.warn(`[KitBackfill] ${u.email} failed: ${state.lastError}`);
      }
      await sleep(CALL_GAP_MS);
    }
    logger.info(`[KitBackfill] DONE: ${state.sent} sent, ${state.failed} failed in ${((Date.now() - t0) / 60000).toFixed(1)} min`);
  } catch (err) {
    state.lastError = err instanceof Error ? err.message : String(err);
    logger.error(`[KitBackfill] aborted: ${state.lastError}`);
  } finally {
    state.running = false;
    state.done = true;
    state.finishedAt = new Date().toISOString();
  }
}

export function startKitBackfill(): BackfillState {
  if (state.running) return getKitBackfillStatus();
  state.running = true;
  state.done = false;
  state.sent = 0;
  state.failed = 0;
  state.total = 0;
  state.startedAt = new Date().toISOString();
  state.finishedAt = null;
  state.lastError = null;
  state.failedEmails = [];
  // Fire-and-forget — survives the HTTP request like the schedulers do
  void runBackfill();
  return getKitBackfillStatus();
}
