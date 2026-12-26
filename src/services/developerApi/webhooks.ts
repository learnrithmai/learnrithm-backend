/**
 * Webhooks: Learnrithm tells a partner's server when something happens, so
 * the partner does not have to keep asking.
 *
 *  - One HTTPS address per partner, set from the dashboard.
 *  - Every delivery is signed (Standard Webhooks: `webhook-id`,
 *    `webhook-timestamp`, `webhook-signature: v1,<base64 HMAC-SHA256>` over
 *    `id.timestamp.body`) with a secret shown to the partner once. The secret
 *    is stored encrypted, because we need it back to sign.
 *  - The address is the partner's to choose, so it is treated as hostile: only
 *    https, only hosts that resolve to public addresses (checked at connect
 *    time, which also defeats DNS rebinding), no redirects, a short timeout,
 *    and the response body is never read.
 *  - A failed delivery is retried twice. Each event's outcome is kept for the
 *    dashboard. Delivery runs in this process: a restart drops retries that
 *    were waiting, which is why partners can still read the same facts from
 *    the API.
 */
import crypto from 'node:crypto';
import https from 'node:https';
import type dns from 'node:dns';
import { ENV } from '@/validations/envSchema';
import logger from '@/utils/chalkLogger';
import { publicOnlyLookup } from '@/services/mcp/safeFetch';
import { DevApiError } from './guard';
import { devStore, newId, type Partner, type WebhookDelivery } from './store';

export const WEBHOOK_EVENTS = {
  'course.ready': 'A course has finished being written.',
  'course.failed': 'A course could not be written.',
  'credits.added': 'A payment was confirmed and credits were added.',
  'credits.low': 'The balance fell below $1.',
  'credits.exhausted': 'The balance reached zero; requests are being refused.',
  'assignment.submitted': 'A student handed in an assignment.',
  'exam.submitted': 'A student handed in a timed exam.',
  'streak.milestone': 'A student reached a streak of 3, 7, 14, 30, 60, 100, 200 or 365 days.',
  ping: 'A test event sent from the dashboard.',
} as const;
export type WebhookEventType = keyof typeof WEBHOOK_EVENTS;

const RETRY_DELAYS_MS = [0, 5_000, 30_000];
const TIMEOUT_MS = 5_000;
const KEEP_MS = 7 * 86_400_000;

// ── Secret storage ──────────────────────────────────────────────────────────
function storageKey(): Buffer {
  return crypto.createHmac('sha256', ENV.JWT_SECRET).update('developer-api-webhook-secret-v1').digest();
}
function seal(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', storageKey(), iv);
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), body].map((b) => b.toString('base64url')).join('.');
}
function unseal(sealed: string): string | null {
  try {
    const [iv, tag, body] = sealed.split('.').map((part) => Buffer.from(part, 'base64url'));
    const decipher = crypto.createDecipheriv('aes-256-gcm', storageKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}
const newSecret = () => `whsec_${crypto.randomBytes(32).toString('base64')}`;

// ── Configuration ───────────────────────────────────────────────────────────
/** The address must be plain https to a named host: no credentials, no odd ports, nothing local by name. */
export function parseWebhookUrl(input: string): URL {
  const bad = (why: string) => new DevApiError(400, 'invalid_webhook_url', `The webhook address ${why}. Use an address like https://yourapp.com/learnrithm/webhook.`);
  // Browsers quietly drop line breaks and tabs inside an address; here they are a sign of tampering.
  if (/[\s\\]/.test(input.trim()) || [...input].some((char) => char.charCodeAt(0) < 32)) throw bad('must not contain spaces or line breaks');
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw bad('is not a valid address');
  }
  if (url.protocol !== 'https:') throw bad('must start with https://');
  if (url.username || url.password) throw bad('must not contain a username or password');
  if (url.port && url.port !== '443' && url.port !== '8443') throw bad('must use port 443 or 8443');
  const host = url.hostname.toLowerCase();
  if (!host.includes('.') || /^[\d.]+$/.test(host) || host.startsWith('[') || /(^|\.)(localhost|local|internal|lan|home|corp|test|invalid|example)$/.test(host) || /(^|\.)learnrithm\.com$/.test(host)) {
    throw bad('must be a public domain name');
  }
  if (input.length > 500) throw bad('is too long');
  url.hash = '';
  return url;
}

/** Events an account can choose between. "ping" is the test event: it is always sent and is not a choice. */
export const SUBSCRIBABLE_EVENTS = (Object.keys(WEBHOOK_EVENTS) as WebhookEventType[]).filter((type) => type !== 'ping');

/** The events an account receives: its own choice, or all of them when it has never chosen. */
export function subscribedEvents(partner: Pick<Partner, 'webhookEvents'>): WebhookEventType[] {
  const chosen = partner.webhookEvents;
  return Array.isArray(chosen) ? SUBSCRIBABLE_EVENTS.filter((type) => chosen.includes(type)) : [...SUBSCRIBABLE_EVENTS];
}

/** Checks a list of event names sent by a caller. "*" (or "all") means every event. */
export function parseEvents(input: unknown): WebhookEventType[] {
  if (input === '*' || input === 'all') return [...SUBSCRIBABLE_EVENTS];
  if (!Array.isArray(input) || input.length > 50) throw new DevApiError(400, 'invalid_request', `events: send a list of event names, or "*" for all. The events are: ${SUBSCRIBABLE_EVENTS.join(', ')}.`);
  if (input.includes('*')) return [...SUBSCRIBABLE_EVENTS];
  const unknown = input.filter((e) => typeof e !== 'string' || !(SUBSCRIBABLE_EVENTS as string[]).includes(e));
  if (unknown.length) throw new DevApiError(400, 'invalid_request', `events: unknown event ${JSON.stringify(String(unknown[0]).slice(0, 40))}. The events are: ${SUBSCRIBABLE_EVENTS.join(', ')}.`);
  return SUBSCRIBABLE_EVENTS.filter((type) => input.includes(type));
}

export function webhookView(partner: Partner) {
  const subscribed = subscribedEvents(partner);
  return {
    url: partner.webhookUrl ?? null,
    has_secret: !!partner.webhookSecret,
    subscribed_events: subscribed,
    events: Object.entries(WEBHOOK_EVENTS).map(([type, description]) => ({ type, description, subscribed: type === 'ping' || subscribed.includes(type as WebhookEventType) })),
  };
}

/**
 * Sets or changes the address, the subscribed events, or both. The signing secret is created the first time an
 * address is set and returned once.
 */
export async function setWebhook(partner: Partner, input: { url?: string; events?: unknown }): Promise<{ url: string; secret: string | null; subscribed_events: WebhookEventType[] }> {
  const url = input.url === undefined ? partner.webhookUrl : parseWebhookUrl(input.url).toString();
  if (!url) throw new DevApiError(400, 'no_webhook', 'Send "url": the https address on your server that will receive events.');
  const events = input.events === undefined ? undefined : parseEvents(input.events);
  const secret = partner.webhookSecret ? null : newSecret();
  await devStore().colls.partners.findAndModify({ _id: partner._id }, { $set: { webhookUrl: url, ...(events ? { webhookEvents: events } : {}), ...(secret ? { webhookSecret: seal(secret) } : {}) } });
  return { url, secret, subscribed_events: events ?? subscribedEvents(partner) };
}
export async function rotateWebhookSecret(partner: Partner): Promise<{ secret: string }> {
  if (!partner.webhookUrl) throw new DevApiError(400, 'no_webhook', 'Set a webhook address first.');
  const secret = newSecret();
  await devStore().colls.partners.findAndModify({ _id: partner._id }, { $set: { webhookSecret: seal(secret) } });
  return { secret };
}
export async function removeWebhook(partner: Partner): Promise<void> {
  await devStore().colls.partners.findAndModify({ _id: partner._id }, { $set: { webhookUrl: null, webhookSecret: null, webhookEvents: null } });
}
export async function listDeliveries(partnerId: string, limit = 20) {
  const rows = (await devStore().colls.webhookDeliveries.find({ partnerId }, { sort: { at: -1 }, limit })) as WebhookDelivery[];
  return rows.map((d) => ({ id: d._id, event_id: d.eventId, type: d.type, status: d.status, http_status: d.httpStatus, attempts: d.attempts, duration_ms: d.ms, error: d.error, at: new Date(d.at).toISOString() }));
}

// ── Sending ─────────────────────────────────────────────────────────────────
export function signWebhook(secret: string, id: string, timestamp: number, body: string): string {
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  return `v1,${crypto.createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64')}`;
}

export interface SendResult {
  ok: boolean;
  httpStatus: number | null;
  error: string | null;
}
type Sender = (url: string, headers: Record<string, string>, body: string) => Promise<SendResult>;

const httpsSender: Sender = (url, headers, body) =>
  new Promise((resolve) => {
    const request = https.request(
      new URL(url),
      { method: 'POST', headers: { ...headers, 'Content-Length': String(Buffer.byteLength(body)) }, lookup: publicOnlyLookup as unknown as typeof dns.lookup, timeout: TIMEOUT_MS },
      (response) => {
        const status = response.statusCode ?? 0;
        response.resume(); // The partner's answer is never read or stored.
        resolve({ ok: status >= 200 && status < 300, httpStatus: status, error: status >= 200 && status < 300 ? null : `HTTP ${status}` });
      },
    );
    request.on('timeout', () => request.destroy(new Error('No answer within 5 seconds')));
    request.on('error', (error) => resolve({ ok: false, httpStatus: null, error: plainError(error) }));
    request.end(body);
  });

/** Says what went wrong in words a developer can act on, without echoing internal detail. */
function plainError(error: Error & { code?: string }): string {
  if (/non-public address/.test(error.message)) return 'The address points to a private or internal network, which is not allowed.';
  if (error.code === 'ENOTFOUND' || error.code === 'EAI_AGAIN') return 'The domain could not be found. Check the address.';
  if (error.code === 'ECONNREFUSED') return 'Your server refused the connection.';
  if (error.code === 'ECONNRESET') return 'Your server closed the connection before answering.';
  if (/No answer within/.test(error.message) || error.code === 'ETIMEDOUT') return 'Your server did not answer within 5 seconds.';
  if (/certificate|self.signed|SSL|TLS/i.test(error.message)) return 'The https certificate of your server is not valid.';
  return 'The request to your server failed.';
}

let sender: Sender = httpsSender;
let wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** Tests swap in a fake sender and skip the waits between retries. */
export function setWebhookTransport(fake: Sender | null, noWait = false): void {
  sender = fake ?? httpsSender;
  wait = noWait ? async () => undefined : (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms));
}

let lastPrune = 0;
async function deliver(partner: Partner, type: WebhookEventType, data: Record<string, unknown>, attemptsAllowed: number): Promise<WebhookDelivery | null> {
  const secret = partner.webhookSecret ? unseal(partner.webhookSecret) : null;
  if (!partner.webhookUrl || !secret) return null;
  const now = Date.now();
  const eventId = newId('evt');
  const body = JSON.stringify({ id: eventId, type, created_at: new Date(now).toISOString(), data });
  const delivery: WebhookDelivery = { _id: newId('whd'), partnerId: partner._id, eventId, type, url: partner.webhookUrl, status: 'failed', httpStatus: null, attempts: 0, ms: 0, error: null, at: now };
  for (let attempt = 0; attempt < attemptsAllowed; attempt++) {
    if (RETRY_DELAYS_MS[attempt]) await wait(RETRY_DELAYS_MS[attempt]);
    const started = Date.now();
    const timestamp = Math.floor(started / 1000);
    // The same id on every retry, so the receiver can ignore one it has already handled.
    const result = await sender(partner.webhookUrl, { 'Content-Type': 'application/json', 'User-Agent': 'Learnrithm-Webhooks/1.0', 'webhook-id': eventId, 'webhook-timestamp': String(timestamp), 'webhook-signature': signWebhook(secret, eventId, timestamp, body) }, body);
    delivery.attempts = attempt + 1;
    delivery.ms = Date.now() - started;
    delivery.httpStatus = result.httpStatus;
    delivery.error = result.error;
    if (result.ok) {
      delivery.status = 'delivered';
      break;
    }
  }
  try {
    const { webhookDeliveries } = devStore().colls;
    await webhookDeliveries.insert(delivery);
    if (now - lastPrune > 3_600_000) {
      lastPrune = now;
      await webhookDeliveries.deleteMany({ at: { $lt: now - KEEP_MS } });
    }
  } catch (error) {
    logger.error('DeveloperApi', `webhook delivery not recorded: ${error instanceof Error ? error.message : String(error)}`);
  }
  return delivery;
}

/** Tells the partner about an event, if they have a webhook. Returns at once; never throws. */
export function emitWebhook(partnerId: string, type: WebhookEventType, data: Record<string, unknown>): void {
  void (async () => {
    const partner = await devStore().getPartner(partnerId);
    // Only what the account subscribed to is sent (and nothing is recorded for the rest).
    if (partner?.enabled && partner.webhookUrl && (type === 'ping' || subscribedEvents(partner).includes(type))) await deliver(partner, type, data, RETRY_DELAYS_MS.length);
  })().catch((error) => logger.error('DeveloperApi', `webhook ${type} failed: ${error instanceof Error ? error.message : String(error)}`));
}

/** One immediate test delivery from the dashboard; the result is returned to show on screen. */
export async function sendTestWebhook(partner: Partner) {
  const fresh = (await devStore().getPartner(partner._id)) ?? partner;
  if (!fresh.webhookUrl) throw new DevApiError(400, 'no_webhook', 'Set a webhook address first.');
  const delivery = await deliver(fresh, 'ping', { message: 'This is a test event from Learnrithm.' }, 1);
  if (!delivery) throw new DevApiError(400, 'no_webhook', 'Set a webhook address first.');
  return { delivered: delivery.status === 'delivered', http_status: delivery.httpStatus, duration_ms: delivery.ms, error: delivery.error };
}

// Balance warnings are sent at most once every six hours per partner and kind.
const lastBalanceEvent = new Map<string, number>();
export function emitBalanceWebhook(partnerId: string, balanceMicros: number, now = Date.now()): void {
  const type: WebhookEventType | null = balanceMicros <= 0 ? 'credits.exhausted' : balanceMicros < 1_000_000 ? 'credits.low' : null;
  if (!type) return;
  const key = `${type}|${partnerId}`;
  if (now - (lastBalanceEvent.get(key) ?? 0) < 6 * 3_600_000) return;
  lastBalanceEvent.set(key, now);
  emitWebhook(partnerId, type, { balance_usd: Math.max(0, Math.round(balanceMicros) / 1_000_000) });
}
/** For tests. */
export function resetWebhookState(): void {
  lastBalanceEvent.clear();
  lastPrune = 0;
}
