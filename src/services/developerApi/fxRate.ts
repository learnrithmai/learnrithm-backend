/**
 * Live exchange rates, for top-ups typed in a developer's own currency.
 *
 * Read from a public exchange-rate feed (units of each currency per US
 * dollar), kept in memory and refreshed every few hours, so a checkout never
 * waits on (or fails because of) the feed. Two independent feeds are tried in
 * turn. A feed whose naira figure is outside a sane range is thrown away as
 * broken, and figures too old to trust are not used: Paystack funding then
 * switches off and African partners pay by card through Polar, which is what
 * already happens when no rate is known (see fundingProviderFor), and other
 * currencies fall back to dollars.
 *
 * The amount to charge and the credit it buys are fixed at checkout, so a
 * rate change between checkout and payment never changes what a payment is
 * worth.
 */
import logger from '@/utils/chalkLogger';

/** Feeds publish once a day; four times a day is plenty and survives one being down. */
const REFRESH_MS = 6 * 3_600_000;
/** After this long without a fresh figure the rates are not used. */
const MAX_AGE_MS = 72 * 3_600_000;
const TIMEOUT_MS = 8000;
/** A naira figure outside this means a broken feed, not a real rate. */
const SANE = { min: 300, max: 20_000 };

type Fetcher = (url: string) => Promise<unknown>;

const SOURCES: Array<{ name: string; url: string; pick: (body: any) => unknown }> = [
  { name: 'open.er-api.com', url: 'https://open.er-api.com/v6/latest/USD', pick: (b) => (b?.result === 'success' ? b?.rates : undefined) },
  { name: 'currency-api', url: 'https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.min.json', pick: (b) => b?.usd },
];

let cached: { rates: Record<string, number>; at: number; source: string } | null = null;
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

/** Keeps the three-letter codes with a positive, finite figure; upper-cases them. */
function cleanRates(raw: unknown): Record<string, number> | null {
  if (!raw || typeof raw !== 'object') return null;
  const out: Record<string, number> = {};
  for (const [code, value] of Object.entries(raw as Record<string, unknown>)) {
    if (/^[A-Za-z]{3}$/.test(code) && typeof value === 'number' && Number.isFinite(value) && value > 0) out[code.toUpperCase()] = value;
  }
  // The naira figure doubles as the health check of the whole answer.
  return saneRate(out.NGN) ? out : null;
}

/** Asks the feeds, first good answer wins. Returns the market naira rate, or null when none answered sensibly. */
export async function refreshNgnRate(now = Date.now()): Promise<number | null> {
  for (const source of SOURCES) {
    try {
      const rates = cleanRates(source.pick(await fetcher(source.url)));
      if (rates) {
        cached = { rates: { ...rates, USD: 1 }, at: now, source: source.name };
        return rates.NGN;
      }
      logger.error('DeveloperApi', `exchange rates from ${source.name} were not usable`);
    } catch (error) {
      logger.error('DeveloperApi', `exchange rates from ${source.name} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return null;
}

/** Units of a currency per US dollar at the market rate, or 0 when there is no figure recent enough to trust. */
export function liveRate(currency: string, now = Date.now()): number {
  const code = currency.toUpperCase();
  if (code === 'USD') return 1;
  return cached && now - cached.at <= MAX_AGE_MS ? (cached.rates[code] ?? 0) : 0;
}

/** The market naira rate last read, or 0 when there is none recent enough to trust. */
export function liveNgnPerUsd(now = Date.now()): number {
  return liveRate('NGN', now);
}

export function rateInfo(now = Date.now()): { rate: number; source: string | null; age_hours: number | null; currencies: number } {
  return { rate: liveNgnPerUsd(now), source: cached?.source ?? null, age_hours: cached ? Math.round(((now - cached.at) / 3_600_000) * 10) / 10 : null, currencies: cached ? Object.keys(cached.rates).length : 0 };
}

/** Reads the rates now and keeps them fresh. Safe to call more than once. */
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
