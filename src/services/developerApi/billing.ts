/**
 * API credit top-ups. Balances are in USD; partners in Africa pay through
 * Paystack (charged in naira at DEVELOPER_CREDITS_NGN_PER_USD), everyone else
 * through Polar (charged in USD).
 *
 * Crediting is idempotent: the ledger entry id is the payment reference, so a
 * provider retry or a second verify never credits twice. Amounts are taken
 * from what the provider says was PAID, never from the request.
 */
import { ENV } from '@/validations/envSchema';
import { paystackService } from '@/utils/paystackUtils';
import logger from '@/utils/chalkLogger';
import { escapeHtml } from '@/services/telegramBot';
import { sendAlert } from '@/services/monitoring/alerts';
import { DEV_LIMITS, fundingProviderFor, microsToUsd, ngnPerUsd, polarCreditsProductId } from './config';
import { DevApiError } from './guard';
import { devStore, newId, type Partner } from './store';

export const CREDIT_PURPOSE = 'developer_credits';

function serverUrl(): string {
  return (process.env.SERVER_URL || ENV.SERVER_URL || 'https://backend.learnrithm.com').replace(/\/$/, '');
}

function announce(partner: Partner, amountMicros: number, provider: string): void {
  sendAlert(`💳 <b>Developer API top-up</b>\n<b>${escapeHtml(partner.name)}</b> added $${microsToUsd(amountMicros).toFixed(2)} via ${provider}.`, 'recovery');
}

export interface CheckoutResult {
  provider: 'paystack' | 'polar';
  checkout_url: string;
  reference: string;
  amount_usd: number;
}

export async function createCheckout(partner: Partner, amountUsd: number, provider = fundingProviderFor(partner.country)): Promise<CheckoutResult> {
  if (!Number.isFinite(amountUsd) || amountUsd < DEV_LIMITS.minTopupUsd || amountUsd > DEV_LIMITS.maxTopupUsd) {
    throw new DevApiError(400, 'invalid_amount', `amount_usd must be between ${DEV_LIMITS.minTopupUsd} and ${DEV_LIMITS.maxTopupUsd}.`);
  }
  if (!partner.email) throw new DevApiError(400, 'billing_email_missing', 'This account has no billing email. Contact Learnrithm support.');
  const cents = Math.round(amountUsd * 100);
  const creditMicros = cents * 10_000;
  const store = devStore();

  if (provider === 'paystack') {
    const rate = ngnPerUsd();
    if (!rate) throw new DevApiError(503, 'funding_unavailable', 'Paystack funding is not available yet.');
    const reference = `devcr_${partner._id.slice(-6)}_${Date.now()}_${newId('r').slice(-6)}`;
    const kobo = Math.round((cents / 100) * rate * 100);
    await store.createTopup({ _id: reference, partnerId: partner._id, provider: 'paystack', creditMicros, expectedMinor: kobo, status: 'pending', at: Date.now() });
    const init = await paystackService.initializeTransaction({
      email: partner.email,
      amount: kobo,
      reference,
      callback_url: `${serverUrl()}/developers/billing/paystack/callback`,
      metadata: { purpose: CREDIT_PURPOSE, partnerId: partner._id, creditMicros },
    });
    if (!init.status || !init.data?.authorization_url) {
      await store.setTopupStatus(reference, 'failed');
      throw new DevApiError(502, 'funding_unavailable', 'Could not start the Paystack checkout. Try again.');
    }
    return { provider, checkout_url: init.data.authorization_url, reference, amount_usd: cents / 100 };
  }

  const productId = polarCreditsProductId();
  const token = process.env.POLAR_API_KEY || process.env.POLAR_ACCESS_TOKEN;
  if (!productId || !token) throw new DevApiError(503, 'funding_unavailable', 'Card funding is not available yet.');
  const base = (process.env.POLAR_BASE_URL || 'https://api.polar.sh').replace(/\/$/, '');
  const response = await fetch(`${base}/v1/checkouts/`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      products: [productId],
      // Ad-hoc fixed price: the payer cannot change the amount.
      prices: { [productId]: [{ amount_type: 'fixed', price_amount: cents, price_currency: 'usd' }] },
      customer_email: partner.email,
      success_url: `${serverUrl()}/developers/billing/done`,
      metadata: { purpose: CREDIT_PURPOSE, partnerId: partner._id },
    }),
  });
  if (!response.ok) {
    logger.error('DeveloperApi', `Polar credit checkout failed: ${response.status} ${(await response.text()).slice(0, 300)}`);
    throw new DevApiError(502, 'funding_unavailable', 'Could not start the checkout. Try again.');
  }
  const data = (await response.json()) as { id: string; url: string };
  return { provider: 'polar', checkout_url: data.url, reference: data.id, amount_usd: cents / 100 };
}

/**
 * Checks a Paystack reference with Paystack and credits it once. Safe to call
 * from the public callback: nothing is trusted but Paystack's own answer and
 * the pending row we wrote at checkout.
 */
export async function settlePaystackTopup(reference: string): Promise<'credited' | 'already_credited' | 'not_paid' | 'unknown'> {
  const store = devStore();
  const topup = await store.getTopup(reference);
  if (!topup || topup.provider !== 'paystack') return 'unknown';
  if (topup.status === 'credited') return 'already_credited';
  const verification = await paystackService.verifyTransaction(reference);
  const data = verification?.data;
  if (!verification?.status || !data || data.status !== 'success') return 'not_paid';
  const meta = (data.metadata ?? {}) as Record<string, unknown>;
  if (meta.purpose !== CREDIT_PURPOSE || meta.partnerId !== topup.partnerId || data.amount !== topup.expectedMinor) {
    logger.error('DeveloperApi', `Paystack top-up ${reference} does not match its pending row; NOT credited`);
    await store.setTopupStatus(reference, 'failed');
    return 'not_paid';
  }
  const fresh = await store.credit({
    _id: `paystack:${reference}`,
    partnerId: topup.partnerId,
    type: 'topup',
    amountMicros: topup.creditMicros,
    provider: 'paystack',
    note: null,
    at: Date.now(),
  });
  await store.setTopupStatus(reference, 'credited');
  if (!fresh) return 'already_credited';
  const partner = await store.getPartner(topup.partnerId);
  if (partner) announce(partner, topup.creditMicros, 'Paystack');
  return 'credited';
}

/** Picks up payments whose browser never came back to the callback. Best effort. */
export async function reconcilePendingTopups(partnerId: string): Promise<void> {
  try {
    const cutoff = Date.now() - 48 * 3_600_000;
    for (const topup of await devStore().listPendingTopups(partnerId)) {
      if (topup.at < cutoff) await devStore().setTopupStatus(topup._id, 'failed');
      else await settlePaystackTopup(topup._id).catch(() => undefined);
    }
  } catch {
    /* never blocks a balance read */
  }
}

/**
 * Polar `order.paid` for a credit top-up. Returns true when the order was a
 * developer top-up (handled here, whatever the outcome), so the caller skips
 * the learner subscription logic.
 */
export async function handlePolarCreditOrder(order: Record<string, any>): Promise<boolean> {
  const meta = (order.metadata ?? {}) as Record<string, unknown>;
  if (meta.purpose !== CREDIT_PURPOSE) return false;
  const partnerId = String(meta.partnerId ?? '');
  // Net of discounts, before tax: what the partner actually bought.
  const cents = Number(order.net_amount ?? order.subtotal_amount ?? order.amount ?? 0);
  const currency = String(order.currency ?? 'usd').toLowerCase();
  const partner = partnerId ? await devStore().getPartner(partnerId) : null;
  if (!partner || !Number.isFinite(cents) || cents <= 0 || currency !== 'usd') {
    logger.error('DeveloperApi', `Polar credit order ${order.id}: bad partner/amount/currency (partner=${partnerId}, cents=${cents}, ${currency}); NOT credited`);
    return true;
  }
  const fresh = await devStore().credit({
    _id: `polar:${order.id}`,
    partnerId,
    type: 'topup',
    amountMicros: cents * 10_000,
    provider: 'polar',
    note: null,
    at: Date.now(),
  });
  if (fresh) announce(partner, cents * 10_000, 'Polar');
  return true;
}
