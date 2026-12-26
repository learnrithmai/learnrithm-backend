/**
 * Which currency a developer types top-ups in: the one used in their country.
 * Countries not listed here (and accounts with no country) use US dollars.
 * Whatever they type, credits are always held in US dollars.
 */
const BY_CURRENCY: Record<string, string> = {
  NGN: 'NG',
  GHS: 'GH',
  KES: 'KE',
  ZAR: 'ZA',
  UGX: 'UG',
  TZS: 'TZ',
  RWF: 'RW',
  ETB: 'ET',
  EGP: 'EG',
  MAD: 'MA',
  DZD: 'DZ',
  TND: 'TN',
  ZMW: 'ZM',
  BWP: 'BW',
  NAD: 'NA',
  MZN: 'MZ',
  AOA: 'AO',
  MUR: 'MU',
  GMD: 'GM',
  SLE: 'SL',
  LRD: 'LR',
  MWK: 'MW',
  XOF: 'SN CI BJ BF ML NE TG GW',
  XAF: 'CM GA TD CF CG GQ',
  GBP: 'GB',
  EUR: 'DE FR ES IT NL BE AT IE PT FI GR LU MT CY EE LV LT SK SI HR',
  CAD: 'CA',
  AUD: 'AU',
  NZD: 'NZ',
  CHF: 'CH LI',
  SEK: 'SE',
  NOK: 'NO',
  DKK: 'DK',
  PLN: 'PL',
  CZK: 'CZ',
  HUF: 'HU',
  RON: 'RO',
  BGN: 'BG',
  TRY: 'TR',
  UAH: 'UA',
  ILS: 'IL',
  AED: 'AE',
  SAR: 'SA',
  QAR: 'QA',
  KWD: 'KW',
  BHD: 'BH',
  OMR: 'OM',
  JOD: 'JO',
  INR: 'IN',
  PKR: 'PK',
  BDT: 'BD',
  LKR: 'LK',
  NPR: 'NP',
  IDR: 'ID',
  MYR: 'MY',
  SGD: 'SG',
  THB: 'TH',
  VND: 'VN',
  PHP: 'PH',
  HKD: 'HK',
  TWD: 'TW',
  KRW: 'KR',
  JPY: 'JP',
  CNY: 'CN',
  BRL: 'BR',
  MXN: 'MX',
  ARS: 'AR',
  CLP: 'CL',
  COP: 'CO',
  PEN: 'PE',
  UYU: 'UY',
  JMD: 'JM',
  TTD: 'TT',
};

const BY_COUNTRY = new Map<string, string>();
for (const [currency, countries] of Object.entries(BY_CURRENCY)) for (const country of countries.split(' ')) BY_COUNTRY.set(country, currency);

/** "NG" -> "NGN". US dollars for a country that is not listed, or none. */
export function currencyForCountry(country: string | null | undefined): string {
  return BY_COUNTRY.get((country ?? '').trim().toUpperCase()) ?? 'USD';
}

export const validCurrencyCode = (code: unknown): code is string => typeof code === 'string' && /^[A-Za-z]{3}$/.test(code);

/** Currencies with no cents (amounts are whole numbers). */
const NO_DECIMALS = new Set(['JPY', 'KRW', 'VND', 'UGX', 'RWF', 'XOF', 'XAF', 'CLP', 'IDR']);
export const decimalsOf = (currency: string): number => (NO_DECIMALS.has(currency.toUpperCase()) ? 0 : 2);
