/**
 * API credit top-ups. Balances are in USD; partners in Africa pay through
 * Paystack (charged in naira at DEVELOPER_CREDITS_NGN_PER_USD), everyone else
 * through Polar (charged in USD).
 *
 * Crediting is idempotent: the ledger entry id is the payment reference, so a
 * provider retry or a second verify never credits twice. Amounts are taken
 * from what the provider says was PAID, never from the request.
 */
import { emitWebhook } from './webhooks';
import { sendCreditsEmail } from './emails';
import { receiptFileName, receiptFor, renderReceiptPdf } from './receipts';
import { paystackService } from '@/utils/paystackUtils';
import logger from '@/utils/chalkLogger';
import { escapeHtml } from '@/services/telegramBot';
import { sendAlert } from '@/services/monitoring/alerts';
import { DEV_LIMITS, fundingProviderFor, microsToUsd, minTopupUsdFor, ngnPerUsd, topupLimitsFor, unitsPerUsd, polarCreditsProductId, publicApiUrl } from './config';
import { DevApiError } from './guard';
import { devStore, newId, type Partner } from './store';

export const CREDIT_PURPOSE = 'developer_credits';


/**
 * Tells the account's owner by email that credits landed. Never awaited on a payment path and never throws:
 * the credits are already in the account whatever happens to the email.
 */
export function thankForCredits(partnerId: string, amountMicros: number, kind: 'gift' | 'payment', note?: string | null, ledgerId?: string): void {
  void (async () => {
    const store = devStore();
    const [partner, account] = await Promise.all([store.getPartner(partnerId), store.accountForPartner(partnerId)]);
    const to = account?.email ?? partner?.email;
    if (!partner || !to || amountMicros <= 0) return;
    // A payment's letter carries its receipt. If the PDF cannot be made the letter still goes.
    let receipt: { filename: string; content: Buffer } | undefined;
    if (kind === 'payment' && ledgerId) {
      try {
        const entry = await store.getLedgerEntry(ledgerId);
        const data = entry && entry.partnerId === partnerId ? receiptFor(entry, partner, account) : null;
        if (data) receipt = { filename: receiptFileName(data), content: await renderReceiptPdf(data) };
      } catch (error) {
        logger.error('DeveloperApi', `receipt for ${ledgerId} not made: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    await sendCreditsEmail(to, { name: account?.name ?? partner.name, company: partner.name, amountUsd: microsToUsd(amountMicros), balanceUsd: Math.max(0, microsToUsd(partner.balanceMicros)), kind, note, hasReceipt: !!receipt }, receipt);
  })().catch((error) => logger.error('DeveloperApi', `credits email not sent: ${error instanceof Error ? error.message : String(error)}`));
}

function announce(partner: Partner, amountMicros: number, provider: string, ledgerId?: string): void {
  emitWebhook(partner._id, 'credits.added', { amount_usd: microsToUsd(amountMicros), provider: provider.toLowerCase() });
  thankForCredits(partner._id, amountMicros, 'payment', null, ledgerId);
  sendAlert(`💳 <b>Developer API top-up</b>\n<b>${escapeHtml(partner.name)}</b> added $${microsToUsd(amountMicros).toFixed(2)} via ${provider}.`, 'recovery');
}

/**
 * Credits given by configuration: `DEVELOPER_CREDIT_GRANTS` is a list of
 * `account id = dollars = label` entries separated by semicolons, for example
 * `acct_1f2e…=10=launch-check`. Each entry is applied once: its ledger id is
 * built from the label and the account, so restarts and redeploys never credit
 * twice. To give the same account more later, add an entry with a new label.
 * Only someone who can change the server's configuration can use this, the
 * same people who hold the admin key.
 */
export async function applyConfiguredGrants(raw = process.env.DEVELOPER_CREDIT_GRANTS ?? ''): Promise<number> {
  let applied = 0;
  for (const entry of raw.split(';').map((e) => e.trim()).filter(Boolean)) {
    const [accountId, amount, label] = entry.split('=').map((part) => part.trim());
    const usd = Number(amount);
    if (!/^acct_[0-9a-f]{32}$/.test(accountId ?? '') || !(usd > 0 && usd <= 100) || !/^[\w-]{1,40}$/.test(label ?? '')) {
      logger.error('DeveloperApi', `configured grant ignored (needs "acct_id=dollars=label", at most $100): ${entry.slice(0, 80)}`);
      continue;
    }
    const store = devStore();
    const account = await store.getAccount(accountId);
    const partner = account ? await store.getPartner(account.partnerId) : null;
    if (!partner) {
      logger.error('DeveloperApi', `configured grant ${label}: no such account ${accountId}`);
      continue;
    }
    const fresh = await store.credit({ _id: `grant:config:${label}:${partner._id}`, partnerId: partner._id, type: 'grant', amountMicros: Math.round(usd * 1_000_000), provider: 'admin', note: `Credit: ${label}`, at: Date.now() });
    if (fresh) {
      applied += 1;
      thankForCredits(partner._id, Math.round(usd * 1_000_000), 'gift');
      sendAlert(`🎁 <b>Developer API</b>\n<b>${escapeHtml(partner.name)}</b> was given $${usd.toFixed(2)} in credits by configuration (${escapeHtml(label)}).`, 'recovery');
    }
  }
  return applied;
}

export interface CheckoutResult {
  provider: 'paystack' | 'polar';
  checkout_url: string;
  reference: string;
  /** Credits this payment adds, in US dollars. */
  amount_usd: number;
}

/**
 * A top-up typed in the developer's own currency ("2000" naira, "20" euros). The live rate turns it into
 * dollars of credit, rounded down so a payment never buys more than it paid for. Naira on Paystack is charged
 * exactly as typed; everything else is charged its dollar value by card.
 */
export async function createLocalCheckout(partner: Partner, amount: number, currency: string): Promise<CheckoutResult> {
  const code = currency.toUpperCase();
  const limits = topupLimitsFor(partner.country);
  const perUsd = unitsPerUsd(code);
  if (!perUsd) throw new DevApiError(400, 'unsupported_currency', `Top-ups in ${code} are not available right now. Send amount_usd instead.`);
  const usd = Number.isFinite(amount) ? amount / perUsd : Number.NaN;
  const provider = fundingProviderFor(partner.country);
  const minUsd = code === limits.currency ? limits.min / perUsd : minTopupUsdFor(provider);
  if (!Number.isFinite(usd) || amount <= 0 || usd < minUsd - 1e-9 || usd > DEV_LIMITS.maxTopupUsd) {
    const [min, max] = code === limits.currency ? [limits.min, limits.max] : [Math.ceil(minUsd * perUsd * 100) / 100, Math.floor(DEV_LIMITS.maxTopupUsd * perUsd)];
    throw new DevApiError(400, 'invalid_amount', `The amount must be between ${min} and ${max} ${code}.`);
  }
  if (provider === 'paystack' && code === 'NGN') {
    const kobo = Math.round(amount * 100);
    return createCheckout(partner, usd, provider, { kobo, creditMicros: Math.floor((kobo / 100 / perUsd) * 1_000_000) });
  }
  // Charged in dollars (or, on Paystack, the naira worth of those dollars). Whole cents, rounded down.
  return createCheckout(partner, Math.max(Math.floor(usd * 100) / 100, minTopupUsdFor(provider)), provider);
}

export async function createCheckout(
  partner: Partner,
  amountUsd: number,
  provider = fundingProviderFor(partner.country),
  /** Set by createLocalCheckout: charge exactly this many kobo for exactly this credit. */
  exact?: { kobo: number; creditMicros: number },
): Promise<CheckoutResult> {
  const min = minTopupUsdFor(provider);
  if (!Number.isFinite(amountUsd) || (!exact && amountUsd < min) || amountUsd > DEV_LIMITS.maxTopupUsd) {
    throw new DevApiError(400, 'invalid_amount', `amount_usd must be between ${min} and ${DEV_LIMITS.maxTopupUsd}.`);
  }
  if (!partner.email) throw new DevApiError(400, 'billing_email_missing', 'This account has no billing email. Contact Learnrithm support.');
  const cents = Math.round(amountUsd * 100);
  const creditMicros = exact?.creditMicros ?? cents * 10_000;
  const store = devStore();

  if (provider === 'paystack') {
    const rate = ngnPerUsd();
    if (!rate) throw new DevApiError(503, 'funding_unavailable', 'Paystack funding is not available yet.');
    const reference = `devcr_${partner._id.slice(-6)}_${Date.now()}_${newId('r').slice(-6)}`;
    const kobo = exact?.kobo ?? Math.round((cents / 100) * rate * 100);
    await store.createTopup({ _id: reference, partnerId: partner._id, provider: 'paystack', creditMicros, expectedMinor: kobo, status: 'pending', at: Date.now() });
    const init = await paystackService.initializeTransaction({
      email: partner.email,
      amount: kobo,
      reference,
      callback_url: `${publicApiUrl()}/billing/paystack/callback`,
      metadata: { purpose: CREDIT_PURPOSE, partnerId: partner._id, creditMicros },
    });
    if (!init.status || !init.data?.authorization_url) {
      await store.setTopupStatus(reference, 'failed');
      throw new DevApiError(502, 'funding_unavailable', 'Could not start the Paystack checkout. Try again.');
    }
    return { provider, checkout_url: init.data.authorization_url, reference, amount_usd: microsToUsd(creditMicros) };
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
      success_url: `${publicApiUrl()}/billing/done`,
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
  // When the Paystack account passes its fee on to the payer, `amount` is what we asked for plus the fee, and
  // `requested_amount` is what we asked for. Either way the payer must have covered the amount we asked for, in
  // naira; paying more never credits more, because the credit was fixed at checkout.
  const paid = data as { amount?: unknown; requested_amount?: unknown; currency?: unknown };
  const amount = Number(paid.amount);
  const covered = Number(paid.requested_amount) === topup.expectedMinor || (Number.isFinite(amount) && amount >= topup.expectedMinor);
  const naira = paid.currency === undefined || paid.currency === null || String(paid.currency).toUpperCase() === 'NGN';
  if (meta.purpose !== CREDIT_PURPOSE || meta.partnerId !== topup.partnerId || !covered || !naira) {
    logger.error('DeveloperApi', `Paystack top-up ${reference} does not match its pending row (paid ${String(paid.amount)} ${String(paid.currency ?? '')}, asked ${topup.expectedMinor}); NOT credited`);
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
    reference,
    ...(Number.isFinite(amount) && amount > 0 ? { paidMinor: amount } : {}),
    paidCurrency: 'NGN',
    askedMinor: topup.expectedMinor,
  });
  await store.setTopupStatus(reference, 'credited');
  if (!fresh) return 'already_credited';
  const partner = await store.getPartner(topup.partnerId);
  if (partner) announce(partner, topup.creditMicros, 'Paystack', `paystack:${reference}`);
  return 'credited';
}

/**
 * Paystack webhook (`charge.success`): credits a developer top-up as soon as Paystack reports it, whether or not
 * the payer's browser comes back. True when the charge is a developer top-up, so the caller stops there and it is
 * never treated as a learner's payment. The payload only tells us which reference to look at: the amount and the
 * account come from Paystack's own verify answer and our pending row (settlePaystackTopup).
 */
export async function handlePaystackCreditCharge(data: { reference?: unknown; metadata?: unknown }): Promise<boolean> {
  let meta = data?.metadata as unknown;
  if (typeof meta === 'string') {
    try {
      meta = JSON.parse(meta);
    } catch {
      meta = null;
    }
  }
  const reference = typeof data?.reference === 'string' ? data.reference : '';
  const ours = (meta as Record<string, unknown> | null)?.purpose === CREDIT_PURPOSE || reference.startsWith('devcr_');
  if (!ours) return false;
  const outcome = reference ? await settlePaystackTopup(reference) : 'unknown';
  if (outcome !== 'credited' && outcome !== 'already_credited') {
    logger.error('DeveloperApi', `Paystack webhook for top-up ${reference || '(no reference)'}: ${outcome}; NOT credited`);
  }
  return true;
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
    reference: String(order.id),
    paidMinor: cents,
    paidCurrency: 'USD',
  });
  if (fresh) announce(partner, cents * 10_000, 'Polar', `polar:${order.id}`);
  return true;
}
