/** Developer API limits and prices. Env values are read at call time so tests and ops can change them. */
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
  minTopupUsd: 5,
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
/** Naira charged per 1 USD of credit on Paystack (0 = Paystack funding off). */
export function ngnPerUsd(): number {
  return num('DEVELOPER_CREDITS_NGN_PER_USD', 0);
}
/** Polar product used for credit top-ups (price is set per checkout). */
export function polarCreditsProductId(): string | null {
  return process.env.DEVELOPER_CREDITS_POLAR_PRODUCT_ID || null;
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
export function fundingProviderFor(country: string | null | undefined): 'paystack' | 'polar' {
  return country && AFRICA.has(country.trim().toUpperCase()) ? 'paystack' : 'polar';
}
