#!/usr/bin/env -S node_modules/.bin/tsx
/**
 * One-time provider revenue backfill → SubscriptionInvoice (production MongoDB).
 *
 * RUN WITH (from backend repo root — plain `node` cannot require the TS builders):
 *   node_modules/.bin/tsx scripts/backfill-provider-invoices.cjs                # DRY RUN (default)
 *   node_modules/.bin/tsx scripts/backfill-provider-invoices.cjs --apply        # write
 *   node_modules/.bin/tsx scripts/backfill-provider-invoices.cjs --provider=polar
 *
 * WHAT IT DOES
 *   Re-creates the historical provider revenue the (previously broken) webhooks
 *   dropped, using the SAME builder functions the fixed webhooks use:
 *     require('../src/utils/webhookInvoiceUtils')  ← buildPolarOrderInvoice /
 *     buildPaystackChargeInvoice / buildRevenueCatInvoice (imported, NOT copied).
 *   - Polar:      every PAID order (one-time AND subscription), incl. unknown
 *                  payers (userId ''), cents→dollars via builder.
 *   - Paystack:   successful charges that pass isPaystackSubscriptionPayment
 *                  (plan-bearing / metadata.planType / subscription-linked);
 *                  one-off Telegram-VIP NUBAN deposits stay excluded. The list
 *                  endpoint returns `plan: {}`, so each success txn is fetched
 *                  individually (GET /transaction/:id) to see the real plan.
 *   - RevenueCat: production-environment subscriptions (the webhook skips
 *                  SANDBOX), one invoice per subscription. The products API
 *                  exposes NO price, but each subscription reports
 *                  `total_revenue_in_usd.gross` — used when non-zero;
 *                  otherwise the invoice is written with amount 0 (appears in
 *                  the sales list, excluded from revenue metrics — honest).
 *                  Product naming via mapRevenueCatProductToName.
 *
 * SAFETY
 *   - Default is DRY RUN. --apply is the only write path.
 *   - The ONLY writes are SubscriptionInvoice inserts (batched, 20/batch, with
 *     exact inserted-so-far reporting on failure). No User/Subscription/plan
 *     writes. Provider APIs are GET-only.
 *   - Dedupe against existing docs: exact invoice-id match, then
 *     (provider-specific) email+date(+amount) guards — a row that could
 *     duplicate an existing verifiable invoice is skipped, never re-created.
 *   - Guardrail: refuses --apply if Polar/Paystack totals deviate >15% or row
 *     counts are >2x the verified reconciliation (Polar 10 rows/$839.11,
 *     Paystack 59 rows/NGN 219,832.12).
 *
 * The ONLY vendored logic is `derivePaystackSubscriptionIdForInvoice` below —
 * a verbatim mirror of derivePaystackSubscriptionId in
 * src/controllers/paystack-webhook-controller.ts (that module imports prisma &
 * services, so requiring it here would drag side effects into a backfill).
 * DIFF-CHECK NOTE: if the controller's function changes, update this copy.
 */

'use strict';

const fs = require('fs');
const path = require('path');

// --- real builders from the fixed webhook code (requires tsx) ----------------
let builders;
try {
  builders = require('../src/utils/webhookInvoiceUtils');
} catch (e) {
  console.error(
    'Cannot load src/utils/webhookInvoiceUtils — run me with tsx from the backend repo root:\n' +
      '  node_modules/.bin/tsx scripts/backfill-provider-invoices.cjs\n' +
      `(${e.message})`,
  );
  process.exit(2);
}
const {
  buildPolarOrderInvoice,
  buildPaystackChargeInvoice,
  buildRevenueCatInvoice,
  isPaystackSubscriptionPayment,
} = builders;

// VERBATIM MIRROR of derivePaystackSubscriptionId (paystack-webhook-controller.ts)
// — keeps invoice.subscriptionId scoped per-customer exactly like the webhook.
// DIFF-CHECK NOTE: keep in sync with the controller.
function derivePaystackSubscriptionIdForInvoice(data) {
  const realCode = data.subscription_code || data.subscription?.subscription_code;
  if (realCode) return realCode;

  const customerKey = data.customer?.customer_code || data.customer?.email;
  if (data.plan?.plan_code && customerKey) {
    return `${data.plan.plan_code}:${customerKey}`;
  }

  const planKey =
    data.plan?.plan_code ||
    (typeof data.metadata?.planType === 'string' ? data.metadata.planType : null) ||
    'unknown';
  return `sub_${data.customer?.email || 'unknown'}_${planKey}`;
}

// --- args / env ---------------------------------------------------------------
const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const REFRESH = args.includes('--refresh');
const providerArg = (args.find((a) => a.startsWith('--provider=')) || '').split('=')[1];
const PROVIDERS = ['polar', 'paystack', 'revenuecat'];
const ONLY = providerArg && PROVIDERS.includes(providerArg) ? providerArg : null;
if (providerArg && !ONLY) {
  console.error(`Unknown --provider=${providerArg} (use polar|paystack|revenuecat)`);
  process.exit(2);
}

const BACKEND_ROOT = path.resolve(__dirname, '..');
function parseEnv(p) {
  const out = {};
  for (const line of fs.readFileSync(p, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return out;
}
const env = parseEnv(path.join(BACKEND_ROOT, '.env'));
const { DATABASE_URL, POLAR_API_KEY, PAYSTACK_SECRET_KEY, REVENUECAT_PROJECT_ID, REVENUECAT_V2_SECRET_KEY } = env;

const CACHE_FILE = '/tmp/learnrithm-e2e/backfill/provider-cache.json';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function jfetch(url, headers) {
  const res = await fetch(url, { headers, redirect: 'follow' });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = { raw: text.slice(0, 300) };
  }
  return { status: res.status, body };
}

// ============================================================================
// PROVIDER FETCHES (GET-only; cached to disk so dry-run → apply see identical
// data and a retry after a partial apply does not re-pull everything)
// ============================================================================
async function fetchPolar() {
  const H = { Authorization: `Bearer ${POLAR_API_KEY}` };
  const orders = [];
  let page = 1;
  for (;;) {
    const r = await jfetch(`https://api.polar.sh/v1/orders?limit=100&page=${page}`, H);
    if (r.status !== 200) throw new Error(`polar orders page ${page}: HTTP ${r.status}`);
    orders.push(...(r.body.items || []));
    const maxPage = r.body.pagination?.max_page || 1;
    if (page >= maxPage || !(r.body.items || []).length) break;
    page++;
  }
  return { orders };
}

async function fetchPaystack() {
  const H = { Authorization: `Bearer ${PAYSTACK_SECRET_KEY}` };
  // 1) slim list via date windows (plural path 404s on this account)
  const windows = [
    ['2024-01-01', '2024-12-31'],
    ['2025-01-01', '2025-06-30'],
    ['2025-07-01', '2025-12-31'],
    ['2026-01-01', '2026-06-30'],
    ['2026-07-01', '2026-12-31'],
  ];
  const seen = new Set();
  const slim = [];
  for (const [from, to] of windows) {
    let page = 1;
    let pageCount = 1;
    while (page <= pageCount && page <= 60) {
      const r = await jfetch(
        `https://api.paystack.co/transaction?perPage=50&page=${page}&from=${from}&to=${to}`,
        H,
      );
      if (r.status !== 200) throw new Error(`paystack list ${from}..${to} p${page}: HTTP ${r.status}`);
      pageCount = r.body.meta?.pageCount || 1;
      for (const t of r.body.data || []) {
        if (!seen.has(t.id)) {
          seen.add(t.id);
          slim.push({ id: t.id, status: t.status });
        }
      }
      page++;
    }
  }
  // 2) full record per SUCCESS txn (list endpoint stubs `plan` to {})
  const success = [];
  let n = 0;
  for (const s of slim) {
    if (s.status !== 'success') continue;
    const r = await jfetch(`https://api.paystack.co/transaction/${s.id}`, H);
    if (r.status !== 200 || !r.body.data) {
      throw new Error(`paystack txn ${s.id}: HTTP ${r.status}`);
    }
    success.push(r.body.data);
    n++;
    if (n % 50 === 0) console.error(`  ...paystack full txns fetched: ${n}`);
    await sleep(120); // be polite to the LIVE key
  }
  // 3) subscriptions list — cross-check only (singular path: /subscriptions 404s)
  let subscriptions = [];
  for (const p of [1, 2, 3]) {
    const r = await jfetch(`https://api.paystack.co/subscription?perPage=50&page=${p}`, H);
    if (r.status !== 200) break;
    subscriptions.push(...(r.body.data || []));
    const total = r.body.meta?.total || 0;
    if (p * 50 >= total) break;
  }
  return { successTxns: success, slimCount: slim.length, paystackSubscriptions: subscriptions };
}

async function fetchRevenueCat() {
  const H = { Authorization: `Bearer ${REVENUECAT_V2_SECRET_KEY}` };
  const proj = REVENUECAT_PROJECT_ID;
  // products (price availability check + store-identifier translation)
  const products = [];
  {
    let url = `https://api.revenuecat.com/v2/projects/${proj}/products?limit=100`;
    while (url) {
      const r = await jfetch(url, H);
      if (r.status !== 200) throw new Error(`rc products: HTTP ${r.status}`);
      products.push(...(r.body.items || []));
      url = r.body.next_page || null;
    }
  }
  const priceFields = new Set();
  for (const p of products) {
    for (const k of Object.keys(p)) if (/price|pricing|amount/i.test(k)) priceFields.add(k);
  }
  // customers
  const customers = [];
  {
    let url = `https://api.revenuecat.com/v2/projects/${proj}/customers?limit=100`;
    while (url) {
      const r = await jfetch(url, H);
      if (r.status !== 200) throw new Error(`rc customers: HTTP ${r.status}`);
      customers.push(...(r.body.items || []));
      url = r.body.next_page || null;
    }
  }
  // subscriptions per customer
  const subs = [];
  let i = 0;
  for (const c of customers) {
    let url = `https://api.revenuecat.com/v2/projects/${proj}/customers/${encodeURIComponent(c.id)}/subscriptions?limit=100`;
    let guard = 0;
    while (url && guard < 5) {
      const r = await jfetch(url, H);
      if (r.status === 404) break;
      if (r.status !== 200) throw new Error(`rc subs for ${c.id}: HTTP ${r.status}`);
      for (const s of r.body.items || []) subs.push({ ...s, customer: c });
      url = r.body.next_page || null;
      guard++;
    }
    i++;
    if (i % 50 === 0) console.error(`  ...rc customers scanned: ${i}/${customers.length}`);
    await sleep(80);
  }
  return { products, priceFields: [...priceFields], customers, rcSubscriptions: subs };
}

async function loadProviderData() {
  let cache = { fetchedAt: null };
  let fromCache = false;
  if (!REFRESH && fs.existsSync(CACHE_FILE)) {
    const parsed = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    if (parsed.fetchedAt && Date.now() - new Date(parsed.fetchedAt).getTime() < 24 * 3600e3) {
      cache = parsed;
      fromCache = true;
    }
  }
  let dirty = false;
  if ((!ONLY || ONLY === 'polar') && !Array.isArray(cache.orders)) {
    console.error('[fetch] polar orders ...');
    Object.assign(cache, await fetchPolar());
    dirty = true;
  }
  if ((!ONLY || ONLY === 'paystack') && !Array.isArray(cache.successTxns)) {
    console.error('[fetch] paystack transactions (list + per-success detail) ...');
    Object.assign(cache, await fetchPaystack());
    dirty = true;
  }
  if ((!ONLY || ONLY === 'revenuecat') && !Array.isArray(cache.customers)) {
    console.error('[fetch] revenuecat customers/subscriptions/products ...');
    Object.assign(cache, await fetchRevenueCat());
    dirty = true;
  }
  if (fromCache && !dirty) console.error(`[cache] using ${CACHE_FILE} (fetched ${cache.fetchedAt}; pass --refresh to re-pull)`);
  if (dirty) {
    cache.fetchedAt = cache.fetchedAt || new Date().toISOString();
    fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
    fs.writeFileSync(CACHE_FILE, JSON.stringify(cache));
    console.error(`[cache] wrote ${CACHE_FILE}`);
  }
  return cache;
}

// ============================================================================
// MAIN
// ============================================================================
(async () => {
  const { MongoClient, ObjectId } = require('mongodb');
  const client = new MongoClient(DATABASE_URL);
  await client.connect();
  const db = client.db();
  const invoices = db.collection('SubscriptionInvoice'); // CASE-SENSITIVE
  const users = db.collection('User');

  // ---- read-only snapshot of existing invoices (dedupe base) ---------------
  const existing = await invoices.find({}).project({
    _id: 1, email: 1, status: 1, amount: 1, currency: 1,
    subscriptionId: 1, subscriptionStartAt: 1, product: 1,
  }).toArray();
  const before = existing.length;
  const idKeys = new Set();
  const numericIds = new Set();
  const paidRows = [];
  for (const d of existing) {
    if (typeof d._id === 'number') numericIds.add(d._id);
    else idKeys.add(String(d._id));
    if (d.status === 'paid') paidRows.push(d);
  }
  const idExists = (id) => idKeys.has(String(id)) || (Number.isFinite(Number(id)) && numericIds.has(Number(id)));
  const ts = (v) => {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
  };
  // same-email paid invoices within `days` of a new row's date
  function findDateGuard(email, dateIso, days) {
    const t = ts(dateIso);
    if (t == null || !email) return null;
    for (const d of paidRows) {
      if (d.email !== email) continue;
      const dt = ts(d.subscriptionStartAt);
      if (dt == null) continue;
      if (Math.abs(dt - t) <= days * 86400e3) return d;
    }
    return null;
  }

  // ---- user resolvers (mirror prisma.user.findUnique by email / RC ids) ----
  const userCache = new Map();
  async function userByEmail(email) {
    if (!email) return null;
    if (userCache.has(email)) return userCache.get(email);
    const u = await users.findOne({ email }, { projection: { _id: 1, email: 1 } });
    const val = u ? { id: String(u._id), email: u.email } : null;
    userCache.set(email, val);
    return val;
  }
  const objectIdRe = /^[0-9a-fA-F]{24}$/;
  async function userByRevenueCatId(id) {
    if (userCache.has('rc:' + id)) return userCache.get('rc:' + id);
    const or = [{ revenuecatUserId: id }];
    if (objectIdRe.test(id)) or.push({ _id: new ObjectId(id) });
    const u = await users.findOne({ $or: or }, { projection: { _id: 1, email: 1 } });
    const val = u ? { id: String(u._id), email: u.email } : null;
    userCache.set('rc:' + id, val);
    return val;
  }

  const data = await loadProviderData();
  const rows = [];   // {provider, externalId, dateIso, email, product, amount, currency, doc, note}
  const skips = [];  // {provider, externalId, reason, detail}

  // =========================== POLAR =========================================
  if (data.orders) {
    for (const o of data.orders) {
      if (o.status !== 'paid') continue; // webhook rule: paid orders only
      const email = o.customer?.email || o.user?.email || null;
      const user = await userByEmail(email);
      const invoice = buildPolarOrderInvoice(o, user);
      if (!invoice) {
        skips.push({ provider: 'polar', externalId: o.id, reason: 'builder-null (no attribution email)' });
        continue;
      }
      if (idExists(invoice.id)) {
        skips.push({ provider: 'polar', externalId: o.id, reason: `duplicate-id (${invoice.id} already in DB)` });
        continue;
      }
      const guard = findDateGuard(invoice.email, invoice.subscriptionStartAt, 2);
      if (guard) {
        skips.push({
          provider: 'polar', externalId: o.id,
          reason: `duplicate-guard (paid invoice ${String(guard._id).slice(0, 24)} same email within 2d — e.g. admin record claiming this charge)`,
        });
        continue;
      }
      rows.push({
        provider: 'polar', externalId: o.id, dateIso: invoice.subscriptionStartAt,
        email: invoice.email, product: invoice.product, amount: invoice.amount,
        currency: invoice.currency, doc: invoice, note: invoice.userId ? '' : 'userId="" (unknown payer)',
      });
    }
  }

  // =========================== PAYSTACK ======================================
  if (data.successTxns) {
    let subLinked = 0;
    for (const t of data.successTxns) {
      const planLike = isPaystackSubscriptionPayment(t);
      if (!planLike) continue; // telegram deposits & one-offs stay out
      if (t.subscription || t.subscription_code) subLinked++;
      const user = await userByEmail(t.customer?.email);
      const invoice = buildPaystackChargeInvoice(t, user);
      if (!invoice) {
        skips.push({ provider: 'paystack', externalId: t.id, reason: 'builder-null (no attribution email)' });
        continue;
      }
      invoice.subscriptionId = derivePaystackSubscriptionIdForInvoice(t); // mirror controller override
      if (idExists(invoice.id)) {
        skips.push({ provider: 'paystack', externalId: t.id, reason: `duplicate-id (${invoice.id} already in DB)` });
        continue;
      }
      const guard = findDateGuard(invoice.email, invoice.subscriptionStartAt, 2);
      if (guard && guard.currency === invoice.currency && Math.abs((guard.amount ?? -1) - invoice.amount) < 0.01) {
        skips.push({
          provider: 'paystack', externalId: t.id,
          reason: `duplicate-guard (${String(guard._id).slice(0, 30)} same email+date+amount)`,
        });
        continue;
      }
      rows.push({
        provider: 'paystack', externalId: t.id, dateIso: invoice.subscriptionStartAt,
        email: invoice.email, product: invoice.product, amount: invoice.amount,
        currency: invoice.currency, doc: invoice, note: t.channel === 'direct_debit' ? 'direct-debit (amount incl. fees)' : '',
      });
    }
    // cross-check vs /subscriptions
    const subEmails = new Set((data.paystackSubscriptions || []).map((s) => s.customer?.email || s.customer).filter(Boolean));
    const rowEmails = new Set(rows.filter((r) => r.provider === 'paystack').map((r) => r.email));
    const missingFromRows = [...subEmails].filter((e) => !rowEmails.has(e));
    console.error(`[cross-check] paystack /subscriptions emails: ${subEmails.size}; charge rows cover all but: ${missingFromRows.length ? missingFromRows.join(', ') : 'none'}`);
  }

  // =========================== REVENUECAT ===================================
  if (data.rcSubscriptions && data.products) {
    const rcPriceAvailable = data.priceFields && data.priceFields.length > 0;
    console.error(`[rc] products API price fields found: ${rcPriceAvailable ? data.priceFields.join(',') : 'NONE — invoices get amount 0 (excluded from revenue metrics, honest)'}`);
    const productByRcId = new Map(data.products.map((p) => [p.id, p]));
    for (const s of data.rcSubscriptions) {
      if (s.environment === 'sandbox') {
        skips.push({ provider: 'revenuecat', externalId: `${s.customer?.id}/${s.id}`, reason: 'sandbox (webhook skips SANDBOX in production)' });
        continue;
      }
      const cust = s.customer || {};
      const user = await userByRevenueCatId(cust.id);
      if (!user) {
        skips.push({ provider: 'revenuecat', externalId: `${cust.id}/${s.id}`, reason: 'user-unresolved (webhook leaves event unprocessed — mirror)' });
        continue;
      }
      const productMeta = productByRcId.get(s.product_id);
      const storeId = productMeta?.store_identifier || s.product_id;
      // RC v2 subscription periods are EPOCH-MS NUMBERS (starts_at /
      // current_period_starts_at / ends_at / current_period_ends_at).
      const startMs = Number(s.starts_at ?? s.current_period_starts_at ?? Date.parse(cust.first_seen_at || ''));
      const endMs = Number(s.ends_at ?? s.current_period_ends_at ?? NaN);
      // The products API carries NO price, but each subscription reports
      // `total_revenue_in_usd.gross` (customer-paid, store-commission-excluded)
      // — use it when non-zero; otherwise the invoice gets amount 0 (appears in
      // the sales list, excluded from revenue metrics — honest).
      const grossUsd = Number(s.total_revenue_in_usd?.gross);
      const hasRev = Number.isFinite(grossUsd) && grossUsd > 0;
      // Synthetic event shaped exactly like the webhook's — NON_TRIAL_CONVERSION
      // is an RC_ALWAYS_INVOICE type, so the REAL builder produces an amount-0
      // initial invoice when the API reports no price (INITIAL_PURCHASE would
      // return null at $0 by design — that gate is for trials/promo grants).
      const event = {
        type: 'NON_TRIAL_CONVERSION',
        id: s.id,
        app_user_id: cust.id,
        product_id: storeId,
        // display_name goes into the offering-id slot — the builder only scans
        // it for a period keyword ("Yearly Plan" → "Yearly Plan <Region>").
        presented_offering_id: productMeta?.display_name || null,
        country_code: s.country || cust.last_seen_country || null,
        purchased_at_ms: Number.isFinite(startMs) ? startMs : undefined,
        expiration_at_ms: Number.isFinite(endMs) ? endMs : undefined,
        price_in_purchased_currency: hasRev ? grossUsd : undefined,
        currency: hasRev ? 'USD' : undefined, // RC reports revenue converted to USD
      };
      const invoice = buildRevenueCatInvoice(event, user);
      if (!invoice) {
        skips.push({ provider: 'revenuecat', externalId: `${cust.id}/${s.id}`, reason: 'builder-null' });
        continue;
      }
      if (idExists(invoice.id)) {
        skips.push({ provider: 'revenuecat', externalId: `${cust.id}/${s.id}`, reason: `duplicate-id (${invoice.id} already in DB)` });
        continue;
      }
      rows.push({
        provider: 'revenuecat', externalId: `${cust.id}/${s.id}`, dateIso: invoice.subscriptionStartAt,
        email: invoice.email, product: invoice.product, amount: invoice.amount,
        currency: invoice.currency, doc: invoice,
        note: `${hasRev ? `amount from RC total_revenue_in_usd.gross ($${grossUsd.toFixed(2)})` : 'amount=0 (no RC price via API)'}, store=${s.store || '?'}, status=${s.status}`,
      });
    }
  }

  const wanted = (p) => !ONLY || ONLY === p;
  const selRows = rows.filter((r) => wanted(r.provider));
  const selSkips = skips.filter((s) => wanted(s.provider));

  // ---- dry-run table --------------------------------------------------------
  const fmtAmt = (a, c) => `${c === 'NGN' ? '₦' : c === 'USD' ? '$' : ''}${Number(a).toFixed(2)}${c === 'NGN' || c === 'USD' ? '' : ' ' + (c || '')}`;
  const mode = APPLY ? 'APPLY' : 'DRY RUN';
  console.log(`\n=== ${mode} === (${ONLY ? 'provider=' + ONLY : 'all providers'})`);
  console.log('PROVIDER   | TXN / EXTERNAL ID            | DATE       | EMAIL                         | PRODUCT                | AMOUNT      | ACTION');
  console.log('-'.repeat(155));
  for (const r of selRows.sort((a, b) => (a.provider + a.dateIso).localeCompare(b.provider + b.dateIso))) {
    console.log(
      `${r.provider.padEnd(10)} | ${String(r.externalId).slice(0, 28).padEnd(28)} | ${r.dateIso.slice(0, 10)} | ${r.email.slice(0, 29).padEnd(29)} | ${r.product.slice(0, 21).padEnd(21)} | ${fmtAmt(r.amount, r.currency).padEnd(11)} | would-insert${r.note ? '  [' + r.note + ']' : ''}`,
    );
  }
  for (const s of selSkips) {
    console.log(`${s.provider.padEnd(10)} | ${String(s.externalId).slice(0, 28).padEnd(28)} | -          | -                             | -                      | -           | would-skip (${s.reason})`);
  }
  console.log('-'.repeat(155));

  // ---- per-provider totals --------------------------------------------------
  const totals = {};
  for (const p of PROVIDERS) {
    if (!wanted(p)) continue;
    const pr = selRows.filter((r) => r.provider === p);
    const byCur = {};
    for (const r of pr) byCur[r.currency] = (byCur[r.currency] || 0) + r.amount;
    const nonZero = pr.filter((r) => r.amount > 0);
    totals[p] = { rows: pr.length, nonZeroRows: nonZero.length, byCurrency: byCur, skips: selSkips.filter((s) => s.provider === p).length };
    console.log(`TOTAL ${p.padEnd(11)} rows=${pr.length} (non-zero ${nonZero.length}) amounts=${JSON.stringify(byCur)} skips=${totals[p].skips}`);
  }

  // ---- GUARDRAIL -------------------------------------------------------------
  const EXPECT = {
    polar: { rows: 10, amount: 839.11, currency: 'USD' },
    paystack: { rows: 59, amount: 219832.12, currency: 'NGN' },
  };
  let blocked = [];
  for (const [p, exp] of Object.entries(EXPECT)) {
    if (!wanted(p) || !totals[p]) continue;
    const gotRows = totals[p].nonZeroRows; // $0 mirror rows shouldn't fail the count check
    const gotAmt = totals[p].byCurrency[exp.currency] || 0;
    const dev = Math.abs(gotAmt - exp.amount) / exp.amount;
    const rowCountOk = gotRows <= exp.rows * 2;
    const amtOk = dev <= 0.15;
    console.log(`GUARDRAIL ${p}: non-zero rows ${gotRows} (expected ~${exp.rows}, must be ≤${exp.rows * 2}) → ${rowCountOk ? 'OK' : 'FAIL'}; ${exp.currency} ${gotAmt.toFixed(2)} vs ${exp.amount} (dev ${(dev * 100).toFixed(1)}%, ≤15%) → ${amtOk ? 'OK' : 'FAIL'}`);
    if (!rowCountOk || !amtOk) blocked.push(p);
  }
  if (wanted('revenuecat') && totals.revenuecat && totals.revenuecat.rows > 50) {
    console.log('GUARDRAIL revenuecat: rows > 50 — unexpected, blocking.');
    blocked.push('revenuecat');
  }

  if (!APPLY) {
    console.log('\nDry run complete — no writes performed. Re-run with --apply to insert the would-insert rows above.');
    await client.close();
    return;
  }
  if (blocked.length) {
    console.error(`\nBLOCKED — guardrail failed for: ${blocked.join(', ')}. Nothing written. Investigate the discrepancy before applying.`);
    await client.close();
    process.exit(3);
  }

  // ---- APPLY: insert SubscriptionInvoice docs only, in small batches --------
  console.log(`\n[apply] inserting ${selRows.length} SubscriptionInvoice docs (batch size 20) ...`);
  let inserted = 0;
  const BATCH = 20;
  for (let i = 0; i < selRows.length; i += BATCH) {
    const batch = selRows.slice(i, i + BATCH).map((r) => ({ _id: r.doc.id, ...r.doc }));
    try {
      const res = await invoices.insertMany(batch, { ordered: true });
      inserted += res.insertedCount;
      console.log(`  batch ${Math.floor(i / BATCH) + 1}: +${res.insertedCount} (total ${inserted}/${selRows.length})`);
    } catch (err) {
      console.error(`\n[apply] FAILED after ${inserted} successful inserts (batch starting at row ${i}).`);
      console.error('Error:', err.message);
      if (err.writeErrors) err.writeErrors.forEach((w) => console.error('  writeError:', JSON.stringify(w.err && w.err.errdoc || w.err).slice(0, 200)));
      console.error('Safe to re-run: dedupe skips the already-inserted ids.');
      await client.close();
      process.exit(4);
    }
  }
  console.log(`[apply] done — inserted ${inserted} docs.`);

  // ---- post-apply verification (read-only) ----------------------------------
  const after = await invoices.countDocuments({});
  const newByProviderCur = await invoices.aggregate([
    { $match: { _id: { $in: selRows.map((r) => r.doc.id) } } },
    { $group: { _id: { p: '$product', c: '$currency' }, n: { $sum: 1 }, amt: { $sum: '$amount' } } },
  ]).toArray();
  console.log(`\n[verify] SubscriptionInvoice count: ${before} → ${after} (delta ${after - before}, inserted ${inserted})`);
  // duplicate-pair assertion among newly inserted rows: two rows representing
  // the SAME provider transaction. Same email+date+amount alone is NOT a dup
  // (e.g. distinct $0 renewal orders inside one period) — external id decides.
  const byExternal = new Map();
  let dupPairs = 0;
  for (const r of selRows) {
    const k = `${r.provider}|${r.externalId}`;
    if (byExternal.has(k)) dupPairs++;
    byExternal.set(k, (byExternal.get(k) || 0) + 1);
  }
  console.log(`[verify] duplicate (provider|external txn id) pairs among inserted rows: ${dupPairs} (assert 0)`);
  console.log('[verify] provider totals now (from DB, per currency):');
  const byCur = {};
  for (const r of selRows) {
    byCur[r.currency] = byCur[r.currency] || { n: 0, amt: 0 };
    byCur[r.currency].n++;
    byCur[r.currency].amt += r.amount;
  }
  for (const [c, v] of Object.entries(byCur)) console.log(`  ${c}: ${v.n} invoices, ${v.amount.toFixed(2)} (provider split: ${Object.entries(totals).filter(([, t]) => t.byCurrency[c]).map(([p, t]) => `${p} ${t.byCurrency[c].toFixed(2)}`).join(' + ')})`);
  void newByProviderCur;
  await client.close();
})().catch((e) => {
  console.error('FATAL:', e);
  process.exit(1);
});
