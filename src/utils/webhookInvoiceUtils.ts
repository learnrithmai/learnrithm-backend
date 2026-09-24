/**
 * Pure builders for dashboard-compatible `SubscriptionInvoice` documents,
 * shared by the RevenueCat / Polar / Paystack webhook handlers.
 *
 * WHY THIS FILE EXISTS (2026-09-23 reconciliation):
 *   - The RevenueCat webhook never wrote invoices → all app-store/play-store
 *     revenue was invisible to the dashboard.
 *   - Polar order.paid invoices were dropped whenever no matching User row
 *     existed (10 paid orders worth $839.11 missing) and used fallback
 *     end-dates unrelated to the real billing period.
 *   - Paystack invoices were only created when `metadata.planType` was set;
 *     subscription-cron charges carry `metadata.invoice_action` instead, so
 *     all 59 card/direct-debit recurring charges (NGN 219,832.12) were
 *     dropped. Invoice ids also embedded `Date.now()` → retries duplicated.
 *
 * INVARIANTS every builder enforces (the dashboard reads these exact shapes):
 *   - amount    : NUMBER in MAJOR units (dollars/naira — cents/kobo ÷ 100),
 *                 never guessed from product names. 0 when the provider did
 *                 not report a price.
 *   - currency  : UPPERCASE ISO-4217 ('USD' | 'NGN' | 'GBP' | …).
 *   - dates     : ISO-8601 UTC strings (e.g. 2026-01-05T09:01:00.000Z).
 *                 NOTE: stored as strings, not BSON dates, because the live
 *                 Mongo collection mixes legacy JS-Date strings and both
 *                 Prisma schemas type these columns String — writing BSON
 *                 dates makes every legacy read fail (P2023, verified).
 *                 ISO strings sort lexicographically == chronologically and
 *                 `new Date(iso)` parses them anywhere.
 *   - id        : DETERMINISTIC per provider transaction, so webhook retries
 *                 upsert instead of duplicating.
 *   - status    : 'paid' (money moved events only).
 *
 * This module is intentionally free of imports (no prisma / no services) so it
 * is unit-testable in isolation.
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Subset of User the builders need — keep compatible with prisma User picks. */
export interface InvoiceUserRef {
  id: string;
  email: string;
}

/** Shape handed to prisma.subscriptionInvoice.upsert by the webhook handlers. */
export interface DashboardSubscriptionInvoice {
  id: string;
  subscriptionId: string;
  userId: string;
  email: string;
  status: string;
  product: string;
  billingReason: string;
  amount: number;
  currency: string;
  subscriptionStartAt: string;
  subscriptionEndAt: string;
  cardBrand?: string | null;
  cardLastFour?: string | null;
}

// ---------------------------------------------------------------------------
// Primitive normalizers
// ---------------------------------------------------------------------------

/**
 * Normalize any provider date representation to an ISO-8601 UTC string.
 * Handles: epoch ms / epoch s numbers, Date objects, ISO strings, and the
 * legacy JS-Date toString() format ("Sun Apr 06 2025 22:27:35 GMT+0000 ...")
 * already polluting the collection — we must never WRITE that format again,
 * but normalizing it keeps period math sane if it ever round-trips.
 */
export function toIsoDate(value: unknown, fallback?: Date | number | string | null): string | null {
  let date: Date | null = null;

  if (value instanceof Date) {
    date = value;
  } else if (typeof value === 'number' && Number.isFinite(value)) {
    // Epoch seconds vs milliseconds heuristic (> Sep 2001 in seconds is > 1e12 in ms)
    date = new Date(value > 1e12 ? value : value * 1000);
  } else if (typeof value === 'string' && value.trim() !== '') {
    const asNumber = Number(value);
    if (Number.isFinite(asNumber) && value.trim() !== '' && /^[\d.]+$/.test(value.trim())) {
      date = new Date(asNumber > 1e12 ? asNumber : asNumber * 1000);
    } else {
      date = new Date(value);
    }
  }

  if (!date || Number.isNaN(date.getTime())) {
    if (fallback !== undefined && fallback !== null) {
      const fb = fallback instanceof Date ? fallback : new Date(fallback);
      return Number.isNaN(fb.getTime()) ? null : fb.toISOString();
    }
    return null;
  }
  return date.toISOString();
}

/** Uppercase 3-letter currency codes; Polar sends lowercase ('usd'). */
export function normalizeCurrencyCode(currency: unknown, fallback = 'USD'): string {
  if (typeof currency === 'string' && /^[A-Za-z]{3}$/.test(currency.trim())) {
    return currency.trim().toUpperCase();
  }
  return fallback;
}

/** Provider minor units (Polar cents / Paystack kobo) → major units, 2dp. */
export function minorUnitsToMajor(minor: unknown): number {
  const n = typeof minor === 'number' ? minor : Number(minor);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round((n / 100) * 100) / 100;
}

/** Add a billing interval to a date — used to derive missing period ends. */
export function addBillingInterval(
  start: Date | string | number,
  interval?: string | null,
): Date {
  let date = start instanceof Date ? new Date(start) : new Date(start);
  if (Number.isNaN(date.getTime())) return new Date();
  const unit = (interval || '').toLowerCase();
  if (unit.includes('week')) {
    date.setUTCDate(date.getUTCDate() + 7);
  } else if (unit.includes('year') || unit.includes('annual')) {
    date.setUTCFullYear(date.getUTCFullYear() + 1);
  } else if (unit.includes('quarter')) {
    date = addMonthsClamped(date, 3);
  } else {
    date = addMonthsClamped(date, 1); // default: monthly
  }
  return date;
}

/** Add months clamping to the target month's last day (Jan 31 → Feb 28). */
function addMonthsClamped(date: Date, months: number): Date {
  const day = date.getUTCDate();
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  const firstOfNext = new Date(Date.UTC(year, month + months, 1));
  const daysInTargetMonth = new Date(
    Date.UTC(firstOfNext.getUTCFullYear(), firstOfNext.getUTCMonth() + 1, 0),
  ).getUTCDate();
  return new Date(
    Date.UTC(
      firstOfNext.getUTCFullYear(),
      firstOfNext.getUTCMonth(),
      Math.min(day, daysInTargetMonth),
      date.getUTCHours(),
      date.getUTCMinutes(),
      date.getUTCSeconds(),
      date.getUTCMilliseconds(),
    ),
  );
}

// ---------------------------------------------------------------------------
// Product naming (dashboard plan naming, e.g. "Weekly Plan Africa")
// ---------------------------------------------------------------------------

const AFRICA_ISO2 = new Set([
  'NG', 'GH', 'KE', 'ZA', 'UG', 'TZ', 'ET', 'EG', 'MA', 'DZ', 'CM', 'CI', 'SN',
  'ZW', 'ZM', 'RW', 'BW', 'NA', 'AO', 'MZ', 'SD', 'LY', 'TN', 'BF', 'ML', 'NE',
  'TD', 'SO', 'MW', 'GN', 'BJ', 'TG', 'SL', 'LR', 'LS', 'SZ', 'MG', 'MU', 'CV',
  'GM', 'GA', 'CG', 'CD', 'GQ', 'ST', 'ER', 'DJ', 'SS', 'KM',
]);

const ASIA_ISO2 = new Set([
  'CN', 'JP', 'KR', 'IN', 'PK', 'BD', 'LK', 'ID', 'MY', 'SG', 'TH', 'VN', 'PH',
  'TW', 'HK', 'MO', 'KH', 'LA', 'MM', 'NP', 'BT', 'BN', 'MV', 'MN', 'AF', 'UZ',
  'KZ', 'KG', 'TJ', 'TM', 'GE', 'AM', 'AZ',
]);

export type BillingRegion = 'Africa' | 'Asia' | 'Global';

/** Region from country code / currency — mirrors the Polar product naming. */
export function resolveRegion(countryCode?: string | null, currency?: string | null): BillingRegion {
  const cur = normalizeCurrencyCode(currency, '');
  if (cur === 'NGN') return 'Africa';
  const cc = (countryCode || '').trim().toUpperCase();
  if (AFRICA_ISO2.has(cc)) return 'Africa';
  if (ASIA_ISO2.has(cc)) return 'Asia';
  return 'Global';
}

/** "Weekly" | "Monthly" | "Yearly" from free text, or null. */
export function extractBillingPeriod(...texts: Array<string | null | undefined>): 'Weekly' | 'Monthly' | 'Yearly' | null {
  const haystack = texts.filter(Boolean).join(' ').toLowerCase();
  if (!haystack) return null;
  if (haystack.includes('week')) return 'Weekly';
  if (haystack.includes('year') || haystack.includes('annual')) return 'Yearly';
  if (haystack.includes('month')) return 'Monthly';
  return null;
}

/**
 * RevenueCat product identifiers look like "learnrithmai_.:learnrithm2026",
 * "00002" or "rc_promo_pro_custom" — the human-readable plan lives in the
 * offering id / country. Map to the dashboard naming ("Monthly Plan Africa"),
 * falling back to the raw product id when nothing matches.
 */
export function mapRevenueCatProductToName(
  productId?: string | null,
  offeringId?: string | null,
  countryCode?: string | null,
  currency?: string | null,
): string {
  const period = extractBillingPeriod(productId, offeringId);
  if (!period) {
    return (productId && productId.trim()) || 'App Store Purchase';
  }
  const region = resolveRegion(countryCode, currency);
  return `${period} Plan ${region}`;
}

/**
 * Paystack plans carry an `interval` ("weekly" | "monthly" | "yearly" |
 * "annually" | "quarterly") and a display name ("Monthly Plan", "Discount",
 * "test plan"). Interval + currency (NGN → Africa pricing) maps to the
 * dashboard naming; falls back to the plan name / code.
 */
export function mapPaystackPlanToName(
  interval?: string | null,
  planName?: string | null,
  currency?: string | null,
): string {
  const period = extractBillingPeriod(interval, planName);
  if (!period) {
    return (planName && planName.trim()) || 'Paystack Subscription';
  }
  const region = resolveRegion(null, currency);
  return `${period} Plan ${region}`;
}

// ---------------------------------------------------------------------------
// Billing reason mappers (dashboard expects 'initial' | 'renewal')
// ---------------------------------------------------------------------------

/** Polar: "purchase" | "subscription_create" → initial, "subscription_cycle" → renewal. */
export function mapPolarBillingReason(billingReason?: string | null): string {
  const br = (billingReason || '').toLowerCase();
  if (br === 'subscription_cycle' || br === 'subscription_change' || br === 'renewal') return 'renewal';
  return 'initial';
}

/** RevenueCat event type → initial/renewal. */
export function mapRevenueCatBillingReason(eventType: string): 'initial' | 'renewal' {
  switch (eventType) {
    case 'RENEWAL':
    case 'SUBSCRIPTION_EXTENDED':
    case 'UNCANCELLATION':
      return 'renewal';
    default:
      return 'initial';
  }
}

// ---------------------------------------------------------------------------
// RevenueCat
// ---------------------------------------------------------------------------

interface RevenueCatInvoiceEvent {
  type: string;
  id?: string;
  app_user_id?: string;
  product_id?: string;
  presented_offering_id?: string | null;
  new_product_id?: string | null;
  transaction_id?: string;
  original_transaction_id?: string;
  purchased_at_ms?: number;
  expiration_at_ms?: number;
  price?: number | null;
  price_in_purchased_currency?: number | null;
  currency?: string | null;
  country_code?: string | null;
  period_type?: string | null;
  subscriber_attributes?: Record<string, { value?: unknown }> | null;
  [key: string]: unknown;
}

/** Events that always represent money moving (invoice even if price missing). */
const RC_ALWAYS_INVOICE = new Set([
  'RENEWAL',
  'TRIAL_CONVERSION',
  'NON_TRIAL_CONVERSION',
  'SUBSCRIPTION_EXTENDED',
  'UNCANCELLATION',
]);

/** Events invoiced only when the event carries a non-zero price. */
const RC_INVOICE_WHEN_PAID = new Set([
  'INITIAL_PURCHASE',
  'NON_RENEWING_PURCHASE',
  'PRODUCT_CHANGE',
]);

/**
 * Build a paid SubscriptionInvoice from a RevenueCat webhook event.
 * Returns null for events that must not produce an invoice (free trials,
 * $0 promotional grants, non-purchase events).
 */
export function buildRevenueCatInvoice(
  event: RevenueCatInvoiceEvent,
  user: InvoiceUserRef,
): DashboardSubscriptionInvoice | null {
  const type = event.type;
  if (!RC_ALWAYS_INVOICE.has(type) && !RC_INVOICE_WHEN_PAID.has(type)) return null;

  // RC reports price already in MAJOR units of `currency`
  // (`price_in_purchased_currency: 4.99, currency: "USD"`). Trials and
  // promotional grants report 0 — never guess a price here (the dashboard's
  // fallback-price guessing is a known overstatement bug; amount 0 is honest).
  const rawPrice = Number(
    event.price_in_purchased_currency ?? event.price ?? 0,
  );
  const amount = Number.isFinite(rawPrice) && rawPrice > 0 ? Math.round(rawPrice * 100) / 100 : 0;

  if (RC_INVOICE_WHEN_PAID.has(type) && amount <= 0) return null; // trial start / promo grant

  const subscriberEmailRaw = event.subscriber_attributes?.['$email']?.value;
  const email =
    (typeof subscriberEmailRaw === 'string' && subscriberEmailRaw) || user.email;

  const productId = event.product_id || event.new_product_id || undefined;
  const product = mapRevenueCatProductToName(
    productId,
    event.presented_offering_id,
    event.country_code,
    event.currency,
  );

  const subscriptionId =
    event.original_transaction_id || event.transaction_id || event.id || type;

  // Deterministic id → webhook retries upsert instead of duplicating.
  const invoiceId = `rc_${event.id || event.transaction_id || `${subscriptionId}_${event.purchased_at_ms ?? 0}`}`;

  const startIso =
    toIsoDate(event.purchased_at_ms, new Date()) || new Date().toISOString();
  const endIso =
    toIsoDate(event.expiration_at_ms, addBillingInterval(startIso, productId)) ||
    new Date().toISOString();

  return {
    id: invoiceId,
    subscriptionId,
    userId: user.id,
    email,
    status: 'paid',
    product,
    billingReason: mapRevenueCatBillingReason(type),
    amount,
    currency: normalizeCurrencyCode(event.currency, 'USD'),
    subscriptionStartAt: startIso,
    subscriptionEndAt: endIso,
    cardBrand: null,
    cardLastFour: null,
  };
}

// ---------------------------------------------------------------------------
// RevenueCat webhook routing helpers (plan / trial / price / dedupe)
// ---------------------------------------------------------------------------
//
// Extracted from the route handler (src/routes/webhooks/revenuecat.ts) so the
// plan-mapping, trial/price branching and dedupe-key logic are unit-testable
// in isolation — this module stays import-free by design. Everything below is
// a NEW additive export; the invoice builders above are untouched.

/** Unified subscription plan values stored on `User.plan`. */
export type RevenueCatPlanType = 'charged_weekly' | 'charged_monthly' | 'charged_yearly';

/**
 * Map an ISO-8601 subscription duration from the RevenueCat products API
 * (`subscription.duration`: 'P1W' | 'P1M' | 'P1Y' | …) to the unified plan
 * value. Weeks/days → weekly, months → monthly, years → yearly.
 * Returns null when the duration is missing/unparseable (caller falls back).
 */
export function mapIsoDurationToPlanType(duration?: string | null): RevenueCatPlanType | null {
  const raw = (duration || '').trim().toUpperCase();
  const m = /^P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)W)?(?:(\d+(?:\.\d+)?)D)?$/.exec(raw);
  if (!m) return null;
  const [, years, months, weeks, days] = m;
  if (years) return 'charged_yearly';
  if (months) return 'charged_monthly';
  if (weeks || days) return 'charged_weekly';
  return null; // bare "P" / all-zero duration
}

/**
 * Legacy keyword heuristic — period words in free text (product id, display
 * name, …). Year checked before week before month, matching the original
 * inline logic in the route handler. Returns null when nothing matches.
 */
export function planTypeFromNameHeuristic(
  ...texts: Array<string | null | undefined>
): RevenueCatPlanType | null {
  const haystack = texts.filter(Boolean).join(' ').toLowerCase();
  if (!haystack) return null;
  if (haystack.includes('year') || haystack.includes('annual')) return 'charged_yearly';
  if (haystack.includes('week')) return 'charged_weekly';
  if (haystack.includes('month')) return 'charged_monthly';
  return null;
}

/** Product catalog entry cached from GET /v2/projects/{id}/products. */
export interface RevenueCatProductMeta {
  /** ISO-8601 subscription duration ('P1W'…) or null (unparsable/absent). */
  duration?: string | null;
  /** Dashboard display name, e.g. "Weekly Plan Africa" — store ids like
   *  "africa" carry no period keyword but the display name does. */
  displayName?: string | null;
}

/**
 * Resolve the unified plan value for a RevenueCat product, most-authoritative
 * source first:
 *   1. `subscription.duration` from the RC products API (authoritative),
 *   2. the product's display name ("Weekly Plan Africa"),
 *   3. the legacy product-id keyword heuristic (API unavailable / unknown
 *      product),
 *   4. 'charged_monthly' (the original default).
 *
 * Promotional / lifetime products keep the legacy default regardless of source
 * so existing dashboard queries are unaffected.
 */
export function resolveRevenueCatPlanType(
  productId?: string | null,
  product?: RevenueCatProductMeta | null,
): RevenueCatPlanType {
  if (/promo|lifetime/.test(`${productId ?? ''} ${product?.displayName ?? ''}`.toLowerCase())) {
    return 'charged_monthly';
  }
  if (product?.duration) {
    const byDuration = mapIsoDurationToPlanType(product.duration);
    if (byDuration) return byDuration;
  }
  return planTypeFromNameHeuristic(product?.displayName, productId) ?? 'charged_monthly';
}

/**
 * Estimate a price from the product id — LEGACY fallback ONLY, used when RC
 * did not report a price (e.g. older event shapes). Never used for trials.
 * (Moved verbatim from the route handler; same values, now testable.)
 */
export function estimatePriceFromProductId(productId?: string | null): number | undefined {
  if (!productId) return undefined;

  const productIdLower = productId.toLowerCase();

  // Simple pattern matching based on common naming conventions
  if (productIdLower.includes('weekly') || productIdLower.includes('week')) {
    return 4.99; // Example weekly price
  } else if (productIdLower.includes('monthly') || productIdLower.includes('month')) {
    return 9.99; // Example monthly price
  } else if (productIdLower.includes('annual') || productIdLower.includes('yearly') || productIdLower.includes('year')) {
    return 79.99; // Example annual price
  }

  // Default fallback
  return 9.99;
}

/** Ad-platform dispatch decision for a RevenueCat purchase-ish event. */
export interface RevenueCatAdTrackingDecision {
  /** Resolved amount in MAJOR units of `currency`. 0 is meaningful (trial/$0). */
  amount: number;
  currency: string;
  /** RC reports period_type 'trial' for the current period (case-insensitive). */
  isTrial: boolean;
  /** True only for INITIAL_PURCHASE while the period is a trial. */
  isTrialStart: boolean;
  /** Send StartTrial (TikTok-only) — $0 trial periods must not fire CompletePayment. */
  sendStartTrial: boolean;
  /** Send CompletePayment — only for genuinely paid amounts (> 0). */
  sendCompletePayment: boolean;
}

/**
 * Trial / price branching for ad-platform dispatch.
 *
 * Fixes two production bugs:
 *   - falsy-zero chain: `price || estimate || 9.99` turned a genuine $0 trial
 *     into a fabricated $9.99 CompletePayment on Meta/TikTok/X. Price is now
 *     nullish-coalesced so 0 stays 0, and a trial with a MISSING price is
 *     treated as $0 rather than estimated.
 *   - trial detection: no live product id contains "trial"; trials are the
 *     event-level `period_type: 'trial'` (live payloads also send 'TRIAL').
 */
export function decideRevenueCatAdTracking(input: {
  eventType: string;
  productId?: string | null;
  periodType?: string | null;
  price?: number | null;
  currency?: string | null;
}): RevenueCatAdTrackingDecision {
  const isTrial = (input.periodType || '').trim().toLowerCase() === 'trial';

  let amount: number;
  if (typeof input.price === 'number' && Number.isFinite(input.price)) {
    amount = input.price; // ?? semantics: a genuine $0 price stays 0
  } else if (isTrial) {
    amount = 0; // never fabricate/estimate a paid price for a trial
  } else {
    amount = estimatePriceFromProductId(input.productId) ?? 9.99; // legacy estimate
  }

  const sendStartTrial = isTrial && amount === 0;
  const sendCompletePayment = !sendStartTrial && amount > 0;

  return {
    amount,
    currency: normalizeCurrencyCode(input.currency, 'USD'),
    isTrial,
    isTrialStart: input.eventType === 'INITIAL_PURCHASE' && isTrial,
    sendStartTrial,
    sendCompletePayment,
  };
}

/** Event subset needed to build the deterministic WebhookEvent id. */
export interface RevenueCatDedupeEventShape {
  type: string;
  app_user_id?: string | null;
  original_app_user_id?: string | null;
  transaction_id?: string | null;
  purchased_at_ms?: number | null;
  expiration_at_ms?: number | null;
  /** ISO-8601 timestamp some RC events carry. */
  event_time?: string | null;
  /** Epoch-ms timestamp RC v2-style events carry. */
  event_timestamp_ms?: number | null;
  [key: string]: unknown;
}

/**
 * Build a deterministic event id for a RevenueCat event (RC sends no top-level
 * id). Retries carry the SAME payload → the SAME id → the WebhookEvent unique
 * constraint makes them idempotent.
 *
 * Events WITH a transaction_id key on `type_user_tx_ts` as before.
 *
 * Events WITHOUT one (PAYWALL_* carry neither a transaction_id nor period
 * timestamps) previously produced a CONSTANT key per (type, user) — exactly
 * one stored event per user per type, ever, silently truncating the funnel
 * (48 impressions = 48 users, one row each). We now mix in a 60-second time
 * bucket: the event's OWN timestamp when present (deterministic across
 * processes and replays), else arrival time.
 *
 * Tradeoff: RC retries seconds-to-minutes apart land in the same bucket and
 * dedupe; two GENUINELY distinct impressions inside one 60s window also
 * collapse into one row (bounded undercount — vastly better than the previous
 * permanent one-per-user cap). A retry arriving >60s later would double-count;
 * RC retry backoff stays within the window, so this is accepted.
 */
export function buildRevenueCatEventId(event: RevenueCatDedupeEventShape): string {
  const appUserId = event.app_user_id || event.original_app_user_id || 'anon';
  const tx = event.transaction_id || 'notx';

  if (tx !== 'notx') {
    const ts = event.purchased_at_ms || event.expiration_at_ms || 0;
    return `rc_${event.type}_${appUserId}_${tx}_${ts}`;
  }

  const ownMs =
    (typeof event.event_timestamp_ms === 'number' && event.event_timestamp_ms) ||
    (typeof event.purchased_at_ms === 'number' && event.purchased_at_ms) ||
    (typeof event.expiration_at_ms === 'number' && event.expiration_at_ms) ||
    (typeof event.event_time === 'string' && Date.parse(event.event_time)) ||
    0;
  const bucketMs = ownMs > 0 ? ownMs : Date.now();
  const bucket = Math.floor(bucketMs / 60_000);
  return `rc_${event.type}_${appUserId}_notx_${bucket}`;
}

// ---------------------------------------------------------------------------
// Polar
// ---------------------------------------------------------------------------

interface PolarOrderData {
  id: string;
  status?: string;
  amount?: number;
  total_amount?: number;
  currency?: string;
  billing_reason?: string;
  invoice_number?: string;
  created_at?: string;
  subscription_id?: string | null;
  current_period_start?: string | null;
  current_period_end?: string | null;
  recurring_interval?: string | null;
  product?: { id: string; name: string; recurring_interval?: string | null } | null;
  customer?: { id?: string; email?: string | null } | null;
  user?: { id?: string; email?: string | null } | null;
  subscription?: { id?: string; current_period_start?: string; current_period_end?: string } | null;
  [key: string]: unknown;
}

/**
 * Build a paid SubscriptionInvoice from a Polar `order.paid` payload.
 * Works for BOTH one-time orders (no subscription_id — previously dropped
 * only if the user was unknown, but see `user` note) and subscription
 * orders (initial + recurring). `user` may be null when the payer has no
 * User row — the invoice is still written (email attribution) so provider
 * revenue is not lost; userId falls back to ''.
 */
export function buildPolarOrderInvoice(
  data: PolarOrderData,
  user: InvoiceUserRef | null,
): DashboardSubscriptionInvoice | null {
  const email = data.customer?.email || data.user?.email || user?.email || null;
  if (!email) return null; // nothing to attribute the charge to

  // Gross amount actually charged (incl. tax): total_amount in CENTS.
  const amount = minorUnitsToMajor(data.total_amount ?? data.amount ?? 0);

  const productName = data.product?.name || 'Pro Plan';
  const recurringInterval =
    data.recurring_interval ?? data.product?.recurring_interval ?? null;

  const subscriptionId =
    data.subscription_id || data.subscription?.id || data.id;

  const invoiceId = data.invoice_number || `polar_${data.id}`;

  const periodStart =
    toIsoDate(
      data.subscription?.current_period_start ||
        data.current_period_start ||
        data.created_at,
      new Date(),
    ) || new Date().toISOString();
  const periodEndRaw =
    data.subscription?.current_period_end || data.current_period_end || null;
  const periodEnd =
    toIsoDate(periodEndRaw) ||
    (recurringInterval
      ? addBillingInterval(periodStart, recurringInterval).toISOString()
      : periodStart); // one-time purchase: no period — start == end

  return {
    id: invoiceId,
    subscriptionId,
    userId: user?.id ?? '',
    email,
    status: 'paid',
    product: productName,
    billingReason: mapPolarBillingReason(data.billing_reason),
    amount,
    currency: normalizeCurrencyCode(data.currency, 'USD'),
    subscriptionStartAt: periodStart,
    subscriptionEndAt: periodEnd,
    cardBrand: null,
    cardLastFour: null,
  };
}

// ---------------------------------------------------------------------------
// Paystack
// ---------------------------------------------------------------------------

interface PaystackChargeData {
  id?: number;
  reference?: string;
  amount?: number;
  requested_amount?: number;
  currency?: string;
  status?: string;
  paid_at?: string;
  created_at?: string;
  next_payment_date?: string | null;
  channel?: string;
  plan?: {
    id?: number;
    name?: string;
    plan_code?: string;
    interval?: string;
    amount?: number;
    currency?: string;
  } | null;
  subscription_code?: string | null;
  subscription?: { subscription_code?: string; status?: string } | null;
  customer?: { email?: string } | null;
  authorization?: { card_type?: string | null; last4?: string | null } | null;
  metadata?: Record<string, unknown> | null;
  [key: string]: unknown;
}

/**
 * A Paystack charge is a subscription payment when it references a plan
 * (subscription-cron charges always carry `plan`) or carries our legacy
 * checkout metadata. One-off payments (e.g. Telegram VIP NUBAN deposits with
 * `metadata.product = telegram_bot_subscription`) intentionally do NOT match
 * and produce no invoice.
 */
export function isPaystackSubscriptionPayment(data: PaystackChargeData): boolean {
  if (data.subscription_code || data.subscription?.subscription_code) return true;
  const plan = data.plan;
  if (plan && (plan.plan_code || plan.id)) return true;
  if (data.metadata && typeof data.metadata.planType === 'string') return true;
  return false;
}

/**
 * Build a paid SubscriptionInvoice from a Paystack `charge.success` payload
 * for a subscription payment. Amount is converted KOBO → NAIRA (major
 * units). Deterministic id `inv_<transaction id>` so retries dedupe.
 */
export function buildPaystackChargeInvoice(
  data: PaystackChargeData,
  user: InvoiceUserRef | null,
): DashboardSubscriptionInvoice | null {
  if (!isPaystackSubscriptionPayment(data)) return null;

  const email = data.customer?.email || user?.email || null;
  if (!email) return null;

  // KOBO → NAIRA. Always the actually-charged amount when present
  // (`amount` includes Paystack fees on direct-debit mandates), plan list
  // price as fallback.
  const amount = minorUnitsToMajor(
    data.amount ?? data.requested_amount ?? data.plan?.amount ?? 0,
  );

  const currency = normalizeCurrencyCode(data.currency || data.plan?.currency, 'NGN');

  const plan = data.plan || null;
  const product =
    mapPaystackPlanToName(plan?.interval, plan?.name, currency) ||
    (typeof data.metadata?.planType === 'string' ? (data.metadata.planType as string) : null) ||
    'Paystack Subscription';

  const subscriptionId =
    data.subscription_code ||
    data.subscription?.subscription_code ||
    plan?.plan_code ||
    (plan?.id ? `plan_${plan.id}` : 'paystack');

  const invoiceId = `inv_${data.id ?? data.reference ?? Date.now()}`;

  // Subscription-cron charges carry metadata.invoice_action — they are
  // renewals. Checkout-initiated charges carry planType/userId — initial.
  const isRenewal =
    Boolean(data.metadata && 'invoice_action' in data.metadata) ||
    Boolean(data.subscription_code || data.subscription?.subscription_code);

  const startIso = toIsoDate(data.paid_at || data.created_at, new Date()) || new Date().toISOString();
  const endIso =
    toIsoDate(data.next_payment_date) ||
    addBillingInterval(startIso, plan?.interval || 'monthly').toISOString();

  // Email lookup is authoritative (user resolved by the controller); the
  // metadata.userId fallback only applies when no user row exists — fixes
  // the wrong-customer attribution where peter's id was stamped on
  // darasimioyetola42's invoice.
  const metadataUserId = data.metadata?.userId;
  const userId = user?.id ?? (typeof metadataUserId === 'string' ? metadataUserId : '');

  return {
    id: invoiceId,
    subscriptionId,
    userId,
    email,
    status: 'paid',
    product,
    billingReason: isRenewal ? 'renewal' : 'initial',
    amount,
    currency,
    subscriptionStartAt: startIso,
    subscriptionEndAt: endIso,
    cardBrand: data.authorization?.card_type?.trim() || null,
    cardLastFour: data.authorization?.last4 || null,
  };
}
