/** Developer API limits and prices. Env values are read at call time so tests and ops can change them. */
import { currencyForCountry, decimalsOf } from './currencies';
import { liveNgnPerUsd, liveRate } from './fxRate';
function num(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v >= 0 && process.env[name] !== undefined && process.env[name] !== '' ? v : fallback;
}

export const DEV_LIMITS = {
  maxMessages: 20,
  maxMessageChars: 4000,
  maxTotalChars: 16000,
  maxContextChars: 600,
  defaultMaxTokens: 500,
  maxMaxTokens: 800,
  requestsPerMinutePerKey: 60,
  requestsPerMinutePerSession: 12,
  concurrentPerPartner: 8,
  /** Failed key attempts from one IP before it is locked out for the window. */
  authFailuresPerIp: 20,
  authFailureWindowSec: 600,
  sessionTtlSec: 3600,
  logInputChars: 2000,
  logOutputChars: 4000,
  /** Messages kept per saved chat session, and how many go to the model each turn. */
  sessionStoredMessages: 200,
  sessionContextMessages: 12,
  maxWeakTopics: 30,
  dashSessionTtlSec: 7 * 86_400,
  maxActiveKeys: 10,
  minPasswordChars: 10,
  /** Polar: under a dollar the card fee eats most of the payment. */
  minTopupUsd: 1,
  /** Paystack: the smallest charge we send, in naira (Paystack itself refuses under ₦50). */
  minTopupNgn: 100,
  maxTopupUsd: 5000,
} as const;

/** Master switch: DEVELOPER_API_ENABLED=false turns every developer route off. */
export function developerApiEnabled(): boolean {
  return process.env.DEVELOPER_API_ENABLED !== 'false';
}
/** Ceiling on messages across ALL partners per UTC day. */
export function globalDailyMessageCap(): number {
  return num('DEVELOPER_API_GLOBAL_DAILY_MESSAGES', 20000);
}
/** USD per 1M tokens charged to partners. */
export function priceInputPerM(): number {
  return num('DEVELOPER_API_PRICE_INPUT_PER_M', 0.5);
}
export function priceOutputPerM(): number {
  return num('DEVELOPER_API_PRICE_OUTPUT_PER_M', 1.5);
}
/**
 * Naira charged per 1 USD of credit on Paystack (0 = Paystack funding off).
 * DEVELOPER_CREDITS_NGN_PER_USD fixes it by hand. Otherwise it is the live market rate (fxRate.ts) plus a small
 * margin (DEVELOPER_CREDITS_FX_SPREAD_PCT, 2% unless set) that covers Paystack's fee and the gap between the
 * published rate and what naira actually buys, rounded up to a whole naira.
 * DEVELOPER_CREDITS_LIVE_RATE=false turns the live rate off.
 */
export function ngnPerUsd(): number {
  const fixed = num('DEVELOPER_CREDITS_NGN_PER_USD', 0);
  if (fixed > 0) return fixed;
  if (process.env.DEVELOPER_CREDITS_LIVE_RATE === 'false') return 0;
  const live = liveNgnPerUsd();
  if (!live) return 0;
  return Math.ceil(live * (1 + fxSpread()));
}
function fxSpread(): number {
  return Math.min(Math.max(num('DEVELOPER_CREDITS_FX_SPREAD_PCT', 2), 0), 20) / 100;
}
/**
 * How many units of a currency one dollar of credit costs: the live market rate plus the same margin as naira.
 * 1 for dollars; 0 when there is no usable rate for that currency (the developer is then asked in dollars).
 */
export function unitsPerUsd(currency: string): number {
  const code = currency.toUpperCase();
  if (code === 'USD') return 1;
  if (code === 'NGN') return ngnPerUsd();
  if (process.env.DEVELOPER_CREDITS_LIVE_RATE === 'false') return 0;
  const live = liveRate(code);
  return live ? live * (1 + fxSpread()) : 0;
}
/** The currency a developer types top-ups in: their country's, when we have a rate for it; dollars otherwise. */
export function topupCurrencyFor(country: string | null | undefined): string {
  const local = currencyForCountry(country);
  return unitsPerUsd(local) > 0 ? local : 'USD';
}
/** Rounds up to the smallest unit people actually type in that currency. */
function roundUpIn(currency: string, amount: number): number {
  const unit = 10 ** decimalsOf(currency);
  return Math.ceil(amount * unit - 1e-9) / unit;
}
/** The smallest and largest top-up for an account, in the currency it types in. */
export function topupLimitsFor(country: string | null | undefined): { currency: string; min: number; max: number; perUsd: number } {
  const currency = topupCurrencyFor(country);
  const perUsd = unitsPerUsd(currency);
  const provider = fundingProviderFor(country);
  const min = currency === 'NGN' && provider === 'paystack' ? DEV_LIMITS.minTopupNgn : roundUpIn(currency, minTopupUsdFor(provider) * perUsd);
  return { currency, min, max: Math.floor(DEV_LIMITS.maxTopupUsd * perUsd), perUsd };
}
/** Who developer emails come from: account emails and letters, and billing emails. Both must be real mailboxes. */
export function developerSender(): { from: string; email: string } {
  const email = (process.env.DEVELOPER_EMAIL_FROM || 'developer@learnrithm.com').trim();
  return { email, from: `Learnrithm AI for Developers <${email}>` };
}
export function billingSender(): { from: string; email: string } {
  const email = (process.env.DEVELOPER_BILLING_EMAIL_FROM || 'billing@learnrithm.com').trim();
  return { email, from: `Learnrithm AI Billing <${email}>` };
}
/** Polar product used for credit top-ups (price is set per checkout). */
export function polarCreditsProductId(): string | null {
  if (process.env.DEVELOPER_CREDITS_POLAR_PRODUCT_ID) return process.env.DEVELOPER_CREDITS_POLAR_PRODUCT_ID;
  // Default: reuse a product from the app's tutor credit packs. The amount is
  // set per checkout, and the order is told apart by its metadata purpose.
  try {
    const packs = JSON.parse(process.env.POLAR_CREDIT_PACK_PRODUCTS || '{}') as Record<string, string>;
    return Object.values(packs).find((id) => typeof id === 'string' && id.length > 0) ?? null;
  } catch {
    return null;
  }
}

/** The address developers call: the api.learnrithm.com front door (gateway/worker.mjs). */
export function publicApiUrl(): string {
  return (process.env.DEVELOPER_API_PUBLIC_URL || 'https://api.learnrithm.com').replace(/\/$/, '');
}

/** DEVELOPER_SIGNUP_ENABLED=false closes self-serve signup (existing accounts keep working). */
export function signupEnabled(): boolean {
  return process.env.DEVELOPER_SIGNUP_ENABLED !== 'false';
}
/** Free credit given to a new self-serve account, in USD (default none). */
export function signupTrialUsd(): number {
  return Math.min(num('DEVELOPER_SIGNUP_TRIAL_USD', 0), 50);
}
/** Where a new developer books an onboarding call with the founder. Empty turns the invitation off. */
export function onboardingCallUrl(): string {
  return (process.env.DEVELOPER_ONBOARDING_CALL_URL ?? 'https://meetings.learnrithm.com/developers').trim();
}
/** Who the welcome email is from. Replies go to this address. */
export function founderIdentity(): { name: string; firstName: string; from: string; email: string } {
  const email = (process.env.DEVELOPER_FOUNDER_EMAIL || 'peter@learnrithm.com').trim();
  const name = (process.env.DEVELOPER_FOUNDER_NAME || 'Peter Okafor').trim();
  return { name, firstName: name.split(' ')[0], email, from: `${name} <${email}>` };
}
/** Sites allowed to call the dashboard API from a browser. */
export function dashboardOrigins(): string[] {
  return (process.env.DEVELOPER_DASHBOARD_ORIGINS || 'https://developers.learnrithm.com')
    .split(',')
    .map((o) => o.trim().replace(/\/$/, ''))
    .filter(Boolean);
}

export function costMicros(promptTokens: number, completionTokens: number): number {
  return Math.ceil(promptTokens * priceInputPerM() + completionTokens * priceOutputPerM());
}
export function microsToUsd(micros: number): number {
  return Math.round(micros) / 1_000_000;
}

/** ISO codes of African countries: these partners fund through Paystack. */
const AFRICA = new Set(
  'DZ AO BJ BW BF BI CV CM CF TD KM CG CD CI DJ EG GQ ER SZ ET GA GM GH GN GW KE LS LR LY MG MW ML MR MU MA MZ NA NE NG RW ST SN SC SL SO ZA SS SD TZ TG TN UG ZM ZW'.split(' '),
);
/**
 * Paystack for African partners, Polar for everyone else. Paystack charges in
 * naira, so it needs DEVELOPER_CREDITS_NGN_PER_USD; until that is set African
 * partners pay by card through Polar instead, so adding credits always works.
 */
export function fundingProviderFor(country: string | null | undefined): 'paystack' | 'polar' {
  const african = !!country && AFRICA.has(country.trim().toUpperCase());
  return african && ngnPerUsd() > 0 ? 'paystack' : 'polar';
}

/**
 * The model that answers Developer API calls. DEVELOPER_API_MODEL names one; otherwise, on DeepSeek, it is
 * `deepseek-flash`, the cheapest model there, whatever the apps themselves run on (OPENAI_MODEL). On any other
 * provider it is undefined, which means the main model.
 */
export function tutorModel(): string | undefined {
  const named = process.env.DEVELOPER_API_MODEL?.trim();
  if (named) return named;
  return /deepseek/i.test(process.env.OPENAI_BASE_URL ?? '') ? 'deepseek-flash' : undefined;
}

/**
 * The smallest top-up for a provider, in US dollars. Paystack has no dollar minimum of ours: it is whatever
 * ₦{minTopupNgn} comes to at the current rate, rounded up to a cent, so a developer can add what they have.
 */
export function minTopupUsdFor(provider: 'paystack' | 'polar'): number {
  if (provider !== 'paystack') return DEV_LIMITS.minTopupUsd;
  const rate = ngnPerUsd();
  if (!rate) return DEV_LIMITS.minTopupUsd;
  return Math.max(0.01, Math.ceil((DEV_LIMITS.minTopupNgn / rate) * 100) / 100);
}
