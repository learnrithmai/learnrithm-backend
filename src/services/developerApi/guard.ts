/**
 * Abuse and cost guards for the developer API: request-rate limits, the
 * concurrent-stream ceiling, daily caps (per end user, per partner, global)
 * and the founder alerts that go with them. Daily counters live in the store;
 * the short-window limiters are in memory (the backend is a single instance).
 */
import { RateLimiterMemory } from 'rate-limiter-flexible';
import { sendAlert } from '@/services/monitoring/alerts';
import { escapeHtml } from '@/services/telegramBot';
import { DEV_LIMITS, costMicros, globalDailyMessageCap, microsToUsd } from './config';
import { dayOf, devStore, type Partner } from './store';
import { emitBalanceWebhook } from './webhooks';

const perKey = new RateLimiterMemory({ keyPrefix: 'dev_key', points: DEV_LIMITS.requestsPerMinutePerKey, duration: 60 });
const perSession = new RateLimiterMemory({ keyPrefix: 'dev_sess', points: DEV_LIMITS.requestsPerMinutePerSession, duration: 60 });
const authFailures = new RateLimiterMemory({ keyPrefix: 'dev_authfail', points: DEV_LIMITS.authFailuresPerIp, duration: DEV_LIMITS.authFailureWindowSec });

export class DevApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryAfterSec?: number,
  ) {
    super(message);
  }
}

// One alert per subject per UTC day, so a capped partner doesn't flood the chat.
const alerted = new Set<string>();
export function alertOnce(subject: string, text: string, now = Date.now()): void {
  const key = `${dayOf(now)}|${subject}`;
  if (alerted.has(key)) return;
  if (alerted.size > 5000) alerted.clear();
  alerted.add(key);
  sendAlert(`🧩 <b>Developer API</b>\n${text}`);
}

export async function isIpLockedOut(ip: string): Promise<boolean> {
  const state = await authFailures.get(ip);
  return !!state && state.consumedPoints >= DEV_LIMITS.authFailuresPerIp;
}
export async function recordAuthFailure(ip: string): Promise<void> {
  let locked = false;
  try {
    locked = (await authFailures.consume(ip)).remainingPoints <= 0;
  } catch {
    locked = true;
  }
  if (locked) {
    alertOnce(`authfail|${ip}`, `Repeated invalid API keys from one IP (${escapeHtml(ip)}). It is locked out for ${DEV_LIMITS.authFailureWindowSec / 60} min.`);
  }
}

export async function checkRate(kind: 'key' | 'session', id: string): Promise<void> {
  try {
    await (kind === 'key' ? perKey : perSession).consume(id);
  } catch (rejection) {
    if (rejection instanceof Error) throw rejection;
    const retry = Math.max(1, Math.ceil(((rejection as { msBeforeNext?: number }).msBeforeNext ?? 1000) / 1000));
    throw new DevApiError(429, 'rate_limited', `Too many requests. Try again in ${retry}s.`, retry);
  }
}

const inFlight = new Map<string, number>();
/** Takes a concurrency slot for the partner; call the returned function when the request ends. */
export function takeSlot(partnerId: string): () => void {
  const n = inFlight.get(partnerId) ?? 0;
  if (n >= DEV_LIMITS.concurrentPerPartner) {
    throw new DevApiError(429, 'too_many_concurrent_requests', 'Too many requests in progress. Try again shortly.', 2);
  }
  inFlight.set(partnerId, n + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (inFlight.get(partnerId) ?? 1) - 1;
    if (left <= 0) inFlight.delete(partnerId);
    else inFlight.set(partnerId, left);
  };
}

/**
 * Counts one message against the three daily caps. A message refused by a
 * later cap is taken back off the earlier counters, so refused requests never
 * use up anyone's allowance.
 */
export async function reserveMessage(partner: Partner, endUserId: string, now = Date.now()): Promise<void> {
  const store = devStore();
  const day = dayOf(now);
  const name = escapeHtml(partner.name);

  const userCount = await store.bumpUserDaily(partner._id, endUserId, day, 1);
  if (userCount > partner.perUserDailyCap) {
    await store.bumpUserDaily(partner._id, endUserId, day, -1);
    throw new DevApiError(429, 'end_user_daily_limit', "This user has reached today's message limit.");
  }

  const partnerDay = await store.bumpDaily(partner._id, day, { messages: 1 });
  if (partnerDay.messages > partner.dailyMessageCap) {
    await store.bumpDaily(partner._id, day, { messages: -1 });
    await store.bumpUserDaily(partner._id, endUserId, day, -1);
    alertOnce(`cap|${partner._id}`, `<b>${name}</b> hit its daily cap of ${partner.dailyMessageCap} messages.`, now);
    throw new DevApiError(429, 'daily_limit', "This account has reached today's message limit.");
  }
  if (partnerDay.messages === Math.ceil(partner.dailyMessageCap * 0.8)) {
    alertOnce(`cap80|${partner._id}`, `<b>${name}</b> is at 80% of its daily cap (${partnerDay.messages}/${partner.dailyMessageCap}).`, now);
  }

  const cap = globalDailyMessageCap();
  const globalDay = await store.bumpDaily('global', day, { messages: 1 });
  if (globalDay.messages > cap) {
    await store.bumpDaily('global', day, { messages: -1 });
    await store.bumpDaily(partner._id, day, { messages: -1 });
    await store.bumpUserDaily(partner._id, endUserId, day, -1);
    alertOnce('cap|global', `GLOBAL daily cap of ${cap} messages reached. All partner traffic is paused until 00:00 UTC.`, now);
    throw new DevApiError(503, 'service_daily_limit', "The service has reached today's capacity. Try again tomorrow.");
  }
}

/** Credits accounts must have money before a request runs. */
export function requireFunds(partner: Partner): void {
  if (partner.billingMode === 'credits' && partner.balanceMicros <= 0) {
    throw new DevApiError(402, 'insufficient_credits', 'This account is out of API credits. Add credits to continue.');
  }
}

/** The most one call of each kind can cost, in micro-dollars, at the current token prices. */
export const HOLD = {
  chat: () => costMicros(16_000, DEV_LIMITS.maxMaxTokens),
  questions: () => costMicros(8_000, 8_000),
  courseStep: () => costMicros(9_000, 6_000),
  flashcards: () => costMicros(8_000, 5_000),
  // A photo is counted by the model as a few thousand input tokens.
  snap: () => costMicros(8_000, 1_500),
};

/**
 * Sets aside the most this call can cost before the model is called, so
 * requests running at the same moment cannot spend the same credits twice and
 * take the balance below zero. The real cost is charged when the call ends
 * (chat `settle`, `recordAction`); the returned function then gives the hold
 * back. Free accounts hold nothing.
 */
export async function holdFunds(partner: Partner, holdMicros: number): Promise<() => Promise<void>> {
  if (partner.billingMode !== 'credits' || holdMicros <= 0) return async () => undefined;
  const store = devStore();
  const after = await store.adjustBalance(partner._id, -holdMicros);
  if (after === null || after < 0) {
    if (after !== null) await store.adjustBalance(partner._id, holdMicros);
    throw new DevApiError(402, 'insufficient_credits', 'This account does not have enough API credits for this request. Add credits to continue.');
  }
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    try {
      const balance = await store.adjustBalance(partner._id, holdMicros);
      // The true balance, now that nothing is set aside for this call.
      if (balance !== null) emitBalanceWebhook(partner._id, balance);
    } catch {
      // The hold stays taken; the nightly reading of the ledger against the balance would show it.
    }
  };
}

export function alertLowBalance(partner: Partner, balanceMicros: number, now = Date.now()): void {
  if (partner.billingMode !== 'credits') return;
  if (balanceMicros <= 0) {
    alertOnce(`empty|${partner._id}`, `<b>${escapeHtml(partner.name)}</b> ran out of API credits.`, now);
  } else if (balanceMicros < 1_000_000) {
    alertOnce(`low|${partner._id}`, `<b>${escapeHtml(partner.name)}</b> is low on API credits ($${microsToUsd(balanceMicros).toFixed(2)} left).`, now);
  }
}

/** Test hook. */
export function resetGuards(): void {
  alerted.clear();
  inFlight.clear();
}
