// src/services/telegramLiveRevenue.ts
/**
 * Live Revenue — truth straight from the payment providers, never the database.
 *
 * Peter's rule: revenue and Pro-user numbers must ALWAYS be queried live from
 * RevenueCat / Paystack / Polar APIs. If a provider is unreachable or
 * unconfigured we report "unavailable" — we never fall back to DB numbers.
 *
 *   Paystack  → GET /transaction?from=&to=&status=success  (sk_ live key)
 *   Polar     → GET /v1/orders  (Bearer token, paged backwards from newest)
 *   RevenueCat→ aggregate revenue needs a v2 secret key (sk_...):
 *               REVENUECAT_V2_SECRET_KEY + REVENUECAT_PROJECT_ID envs.
 *               Per-user entitlement checks work with the v1 appl_ key.
 *
 * All functions never throw; each provider returns an availability flag.
 */

import { CurrencyTotals } from './telegramAnalytics';

export interface ProviderRevenue {
  available: boolean;
  error?: string;
  paid: CurrencyTotals;
  refunded: CurrencyTotals;
  /** Number of successful payments in the window (refund count separate). */
  paymentCount: number;
  refundCount: number;
}

export interface ProviderCount {
  available: boolean;
  error?: string;
  count?: number;
}

export interface LiveRevenueReport {
  paystack: ProviderRevenue;
  polar: ProviderRevenue;
  revenuecat: ProviderRevenue;
}

function emptyRevenue(): ProviderRevenue {
  return { available: false, paid: {}, refunded: {}, paymentCount: 0, refundCount: 0 };
}

function dateOnly(d: Date): string {
  return d.toISOString().slice(0, 10);
}

async function fetchJson(url: string, init: RequestInit): Promise<any> {
  const res = await fetch(url, init);
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status} ${body.slice(0, 120)}`);
  }
  return res.json();
}

// ────────────────────────────────────────────────────────────────
// Paystack
// ────────────────────────────────────────────────────────────────

export async function paystackRevenue(start: Date, end: Date): Promise<ProviderRevenue> {
  const key = process.env.PAYSTACK_SECRET_KEY;
  if (!key) return { ...emptyRevenue(), error: 'PAYSTACK_SECRET_KEY not set' };

  try {
    const result = emptyRevenue();
    result.available = true;

    // from/to are inclusive calendar days; filter precise timestamps client-side.
    let page = 1;
    const maxPages = 10;
    while (page <= maxPages) {
      const json = await fetchJson(
        `https://api.paystack.co/transaction?perPage=100&page=${page}` +
          `&from=${dateOnly(start)}&to=${dateOnly(end)}&status=success`,
        { headers: { Authorization: `Bearer ${key}` } },
      );

      const txns: any[] = json?.data ?? [];
      for (const t of txns) {
        const when = t.paid_at ?? t.created_at;
        const ts = when ? new Date(when).getTime() : NaN;
        if (!Number.isFinite(ts) || ts < start.getTime() || ts >= end.getTime()) continue;
        // Paystack amounts are in the currency's subunit (kobo for NGN).
        const major = (Number(t.amount) || 0) / 100;
        const cur = String(t.currency || 'NGN').toUpperCase();
        result.paid[cur] = (result.paid[cur] || 0) + major;
        result.paymentCount++;
      }

      const pageCount = json?.meta?.pagecount ?? json?.meta?.pageCount;
      if (!pageCount || page >= pageCount || txns.length === 0) break;
      page++;
    }

    return result;
  } catch (error: any) {
    return { ...emptyRevenue(), error: error?.message ?? String(error) };
  }
}

export async function paystackActiveSubscriptions(): Promise<ProviderCount> {
  const key = process.env.PAYSTACK_SECRET_KEY;
  if (!key) return { available: false, error: 'PAYSTACK_SECRET_KEY not set' };
  try {
    let active = 0;
    let page = 1;
    const maxPages = 10;
    while (page <= maxPages) {
      const json = await fetchJson(
        `https://api.paystack.co/subscription?perPage=100&page=${page}`,
        { headers: { Authorization: `Bearer ${key}` } },
      );
      const subs: any[] = json?.data ?? [];
      active += subs.filter((s) => s.status === 'active').length;
      const pageCount = json?.meta?.pagecount ?? json?.meta?.pageCount;
      if (!pageCount || page >= pageCount || subs.length === 0) break;
      page++;
    }
    return { available: true, count: active };
  } catch (error: any) {
    return { available: false, error: error?.message ?? String(error) };
  }
}

// ────────────────────────────────────────────────────────────────
// Polar
// ────────────────────────────────────────────────────────────────

const POLAR_BASE = process.env.POLAR_BASE_URL || 'https://api.polar.sh';

function polarKey(): string | undefined {
  return process.env.POLAR_API_KEY || process.env.POLAR_ACCESS_TOKEN;
}

export async function polarRevenue(start: Date, end: Date): Promise<ProviderRevenue> {
  const key = polarKey();
  if (!key) return { ...emptyRevenue(), error: 'POLAR_API_KEY/POLAR_ACCESS_TOKEN not set' };

  try {
    const result = emptyRevenue();
    result.available = true;

    // Page newest-first until we walk past the window.
    let page = 1;
    const maxPages = 10;
    let sawAnyInWindow = false;
    while (page <= maxPages) {
      const json = await fetchJson(`${POLAR_BASE}/v1/orders?limit=100&page=${page}`, {
        headers: { Authorization: `Bearer ${key}` },
      });

      // Polar's API shape has changed over time — accept either.
      const orders: any[] = json?.result ?? json?.data ?? [];
      if (!orders.length) break;

      let olderThanWindow = false;
      for (const o of orders) {
        const ts = new Date(o.createdAt ?? o.created_at ?? 0).getTime();
        if (!Number.isFinite(ts)) continue;
        if (ts < start.getTime()) {
          olderThanWindow = true;
          continue;
        }
        if (ts >= end.getTime()) continue; // newer than window (timezone edge)
        sawAnyInWindow = true;
        const major = (Number(o.amount) || 0) / 100; // Polar amounts are cents
        const cur = String(o.currency || 'USD').toUpperCase();
        if (o.status === 'refunded') {
          result.refunded[cur] = (result.refunded[cur] || 0) + major;
          result.refundCount++;
        } else {
          result.paid[cur] = (result.paid[cur] || 0) + major;
          result.paymentCount++;
        }
      }

      if (olderThanWindow && sawAnyInWindow) break;
      if (olderThanWindow && page > 1) break;
      page++;
    }

    return result;
  } catch (error: any) {
    return { ...emptyRevenue(), error: error?.message ?? String(error) };
  }
}

export async function polarActiveSubscriptions(): Promise<ProviderCount> {
  const key = polarKey();
  if (!key) return { available: false, error: 'POLAR_API_KEY/POLAR_ACCESS_TOKEN not set' };
  try {
    let active = 0;
    let page = 1;
    const maxPages = 10;
    while (page <= maxPages) {
      const json = await fetchJson(
        `${POLAR_BASE}/v1/subscriptions?limit=100&page=${page}&status=active`,
        { headers: { Authorization: `Bearer ${key}` } },
      );
      const subs: any[] = json?.result ?? json?.data ?? [];
      active += subs.length; // status=active filter applied server-side
      if (subs.length < 100) break;
      page++;
    }
    return { available: true, count: active };
  } catch (error: any) {
    return { available: false, error: error?.message ?? String(error) };
  }
}

// ────────────────────────────────────────────────────────────────
// RevenueCat
// ─────────────────────────────────────────────────────────────────

function rcV2Config(): { key: string; projectId: string } | null {
  const key = process.env.REVENUECAT_V2_SECRET_KEY;
  const projectId = process.env.REVENUECAT_PROJECT_ID;
  return key && projectId ? { key, projectId } : null;
}

/**
 * RevenueCat revenue via the v2 Charts API (`/charts/revenue`), whose
 * summary.total gives {Revenue, Transactions} for the window in USD, net of
 * refunds. Requires REVENUECAT_V2_SECRET_KEY (sk_...) + REVENUECAT_PROJECT_ID.
 */
export async function revenueCatRevenue(start: Date, end: Date): Promise<ProviderRevenue> {
  const cfg = rcV2Config();
  if (!cfg) {
    return { ...emptyRevenue(), error: 'needs REVENUECAT_V2_SECRET_KEY (sk_...) + REVENUECAT_PROJECT_ID' };
  }

  try {
    // start_date/end_date are INCLUSIVE calendar days; our window is
    // half-open [start, end), so pull the end back by 1ms before flooring.
    const startDate = dateOnly(start);
    const endDate = dateOnly(new Date(end.getTime() - 1));

    const url =
      `https://api.revenuecat.com/v2/projects/${encodeURIComponent(cfg.projectId)}` +
      `/charts/revenue?start_date=${startDate}&end_date=${endDate}`;
    const json = await fetchJson(url, { headers: { Authorization: `Bearer ${cfg.key}` } });

    const totals = json?.summary?.total ?? {};
    const revenue = Number(totals['Revenue'] ?? 0) || 0;
    const transactions = Number(totals['Transactions'] ?? 0) || 0;

    const result = emptyRevenue();
    result.available = true;
    if (revenue > 0) result.paid['USD'] = revenue;
    result.paymentCount = transactions;
    return result;
  } catch (error: any) {
    return { ...emptyRevenue(), error: error?.message ?? String(error) };
  }
}

/** RevenueCat active paying subscriptions via /charts/actives (last snapshot). */
export async function revenueCatActiveSubscriptions(): Promise<ProviderCount> {
  const cfg = rcV2Config();
  if (!cfg) return { available: false, error: 'needs REVENUECAT_V2_SECRET_KEY + REVENUECAT_PROJECT_ID' };
  try {
    const today = dateOnly(new Date());
    const url =
      `https://api.revenuecat.com/v2/projects/${encodeURIComponent(cfg.projectId)}` +
      `/charts/actives?start_date=${today}&end_date=${today}`;
    const json = await fetchJson(url, { headers: { Authorization: `Bearer ${cfg.key}` } });
    const values: any[] = json?.values ?? [];
    const last = values.length ? values[values.length - 1] : null;
    return { available: true, count: last ? Number(last.value ?? 0) : 0 };
  } catch (error: any) {
    return { available: false, error: error?.message ?? String(error) };
  }
}

/** Live per-user entitlement check via the v1 app key — used by /find. */
export async function revenueCatEntitlement(
  appUserId: string,
): Promise<{ available: boolean; pro?: boolean; expiresAt?: string | null; error?: string }> {
  const key = process.env.REVENUECAT_API_KEY; // appl_... app key
  if (!key || !appUserId) return { available: false, error: 'REVENUECAT_API_KEY or user id missing' };
  try {
    const json = await fetchJson(
      `https://api.revenuecat.com/v1/subscribers/${encodeURIComponent(appUserId)}`,
      { headers: { Authorization: `Bearer ${key}` } },
    );
    const entitlements = json?.subscriber?.entitlements ?? {};
    const pro = entitlements?.pro;
    if (!pro) return { available: true, pro: false };
    const expired = pro.expires_at && new Date(pro.expires_at).getTime() < Date.now();
    return { available: true, pro: !expired, expiresAt: pro.expires_at ?? null };
  } catch (error: any) {
    return { available: false, error: error?.message ?? String(error) };
  }
}

// ────────────────────────────────────────────────────────────────
// Combined helpers
// ────────────────────────────────────────────────────────────────

export async function liveRevenue(start: Date, end: Date): Promise<LiveRevenueReport> {
  const [paystack, polar, revenuecat] = await Promise.all([
    paystackRevenue(start, end),
    polarRevenue(start, end),
    revenueCatRevenue(start, end),
  ]);
  return { paystack, polar, revenuecat };
}

/** Live active-subscription counts per provider (RC needs v2 key). */
export async function liveProCounts(): Promise<{
  paystack: ProviderCount;
  polar: ProviderCount;
  revenuecat: ProviderCount;
}> {
  const [paystack, polar, revenuecat] = await Promise.all([
    paystackActiveSubscriptions(),
    polarActiveSubscriptions(),
    revenueCatActiveSubscriptions(),
  ]);
  return { paystack, polar, revenuecat };
}
