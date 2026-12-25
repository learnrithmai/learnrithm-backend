/**
 * The naira price of a dollar, for Paystack top-ups.
 *
 * Read from a public exchange-rate feed, kept in memory and refreshed every
 * few hours, so a checkout never waits on (or fails because of) the feed.
 * Two independent feeds are tried in turn. A figure outside a sane range is
 * thrown away, and a figure too old to trust is not used: Paystack funding
 * then switches off and African partners pay by card through Polar, which is
 * what already happens when no rate is known (see fundingProviderFor).
 *
 * The amount to charge is fixed at checkout (the pending top-up stores the
 * credit and the kobo expected), so a rate change between checkout and
 * payment never changes what a payment is worth.
 */
import logger from '@/utils/chalkLogger';

/** Feeds publish once a day; four times a day is plenty and survives one being down. */
const REFRESH_MS = 6 * 3_600_000;
/** After this long without a fresh figure the rate is not used. */
const MAX_AGE_MS = 72 * 3_600_000;
const TIMEOUT_MS = 8000;
/** Anything outside this is a broken feed, not a real rate. */
const SANE = { min: 300, max: 20_000 };

type Fetcher = (url: string) => Promise<unknown>;

const SOURCES: Array<{ name: string; url: string; pick: (body: any) => unknown }> = [
  { name: 'open.er-api.com', url: 'https://open.er-api.com/v6/latest/USD', pick: (b) => (b?.result === 'success' ? b?.rates?.NGN : undefined) },
  { name: 'currency-api', url: 'https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.min.json', pick: (b) => b?.usd?.ngn },
];

let cached: { rate: number; at: number; source: string } | null = null;
let timer: ReturnType<typeof setInterval> | null = null;

async function getJson(url: string): Promise<unknown> {
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

let fetcher: Fetcher = getJson;

export function saneRate(value: unknown): number | null {
  const n = typeof value === 'number' ? value : Number.NaN;
  return Number.isFinite(n) && n >= SANE.min && n <= SANE.max ? n : null;
}

/** Asks the feeds, first good answer wins. Returns the market rate, or null when none answered sensibly. */
export async function refreshNgnRate(now = Date.now()): Promise<number | null> {
  for (const source of SOURCES) {
    try {
      const rate = saneRate(source.pick(await fetcher(source.url)));
      if (rate) {
        cached = { rate, at: now, source: source.name };
        return rate;
      }
      logger.error('DeveloperApi', `exchange rate from ${source.name} was not usable`);
    } catch (error) {
      logger.error('DeveloperApi', `exchange rate from ${source.name} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return null;
}

/** The market rate last read, or 0 when there is none recent enough to trust. */
export function liveNgnPerUsd(now = Date.now()): number {
  return cached && now - cached.at <= MAX_AGE_MS ? cached.rate : 0;
}

export function rateInfo(now = Date.now()): { rate: number; source: string | null; age_hours: number | null } {
  return { rate: liveNgnPerUsd(now), source: cached?.source ?? null, age_hours: cached ? Math.round(((now - cached.at) / 3_600_000) * 10) / 10 : null };
}

/** Reads the rate now and keeps it fresh. Safe to call more than once. */
export function startRateRefresh(): void {
  if (timer) return;
  void refreshNgnRate();
  timer = setInterval(() => void refreshNgnRate(), REFRESH_MS);
  timer.unref?.();
}

/** Test hooks. */
export function setRateFetcher(next: Fetcher | null): void {
  fetcher = next ?? getJson;
}
export function resetRate(): void {
  cached = null;
  if (timer) clearInterval(timer);
  timer = null;
}
