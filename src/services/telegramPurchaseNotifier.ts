// src/services/telegramPurchaseNotifier.ts
/**
 * Telegram Purchase Notifier
 *
 * Founder DM for every money event across all payment providers
 * (RevenueCat, Polar, Paystack). Informational only — never throws, callers
 * fire-and-forget (telegramSignupNotifier contract).
 *
 * Format rules (founder feedback 2026-09-23):
 *   - sparse, one fact per line, blank line between sections
 *   - friendly plan names ("Weekly plan", never "learnrithm_pro_weekly_099")
 *   - always show country, and trial state where relevant
 *   - Pro counts come LIVE from the payment providers, never the database
 */

import { sendTelegramMessage, escapeHtml, friendlyPlanName } from './telegramBot';
import { liveProCounts } from './telegramLiveRevenue';

export type PurchaseEventType =
  | 'purchase'
  | 'trial_start'
  | 'trial_conversion'
  | 'renewal'
  | 'uncancellation'
  | 'cancellation'
  | 'trial_cancellation'
  | 'refund'
  | 'expiration'
  | 'billing_issue';

export interface TelegramPurchaseAlert {
  eventType: PurchaseEventType;
  platform: 'RevenueCat' | 'Polar' | 'Paystack';
  user: { id: string; name?: string | null; email?: string | null; country?: string | null };
  /** Amount in major currency units (dollars/naira, not cents/kobo). */
  amount?: number;
  currency?: string;
  product?: string;
  /** charged_monthly / charged_yearly / ... */
  planType?: string;
  /** e.g. RevenueCat cancel_reason */
  reason?: string;
  /** ISO-2 country from the store/receipt, when the provider sends one. */
  countryCode?: string | null;
}

const EVENT_TITLES: Record<PurchaseEventType, string> = {
  purchase: 'New payment',
  trial_start: 'Free trial started',
  trial_conversion: 'Trial converted to paid',
  renewal: 'Subscription renewed',
  uncancellation: 'Cancellation undone',
  cancellation: 'Subscription cancelled',
  trial_cancellation: 'Free trial cancelled',
  refund: 'Refund issued',
  expiration: 'Subscription expired',
  billing_issue: 'Payment failed (billing issue)',
};

/** Negative money events show first in the title so they're impossible to miss. */
const NEGATIVE: PurchaseEventType[] = ['cancellation', 'trial_cancellation', 'refund', 'expiration', 'billing_issue'];

/**
 * Notify the founder about a money event. Never throws — log-only on failure.
 */
export async function notifyTelegramPurchase(alert: TelegramPurchaseAlert): Promise<{ sent: boolean }> {
  try {
    const html = await formatPurchaseMessage(alert);
    const result = await sendTelegramMessage(html);
    if (result.sent) {
      console.log(`[Telegram Purchase] ✅ ${alert.eventType} (${alert.platform}) for ${alert.user.email ?? alert.user.id}`);
    }
    return result;
  } catch (error: any) {
    console.warn('[Telegram Purchase] Notification failed:', error?.message ?? error);
    return { sent: false };
  }
}

/** Exported for e2e verification — build the card without sending. */
export async function formatPurchaseMessage(alert: TelegramPurchaseAlert): Promise<string> {
  const { eventType, platform, user, amount, currency, product, planType, reason, countryCode } = alert;

  const flag = NEGATIVE.includes(eventType) ? '⚠️' : '✅';
  const plan = friendlyPlanName(product, planType);

  const who = [];
  if (user.name) who.push(`<b>${escapeHtml(user.name)}</b>`);
  if (user.email) who.push(`<code>${escapeHtml(user.email)}</code>`);

  const lines: string[] = [];
  lines.push(`${flag} ${EVENT_TITLES[eventType]} — ${platform}`);
  lines.push('');
  lines.push(who.join(' · ') || 'Unknown user');

  const country = countryCode || user.country;
  if (country && country !== 'Unknown') {
    lines.push(`Country: ${escapeHtml(String(country).toUpperCase())}`);
  }

  if (plan) lines.push(`Plan: ${escapeHtml(plan)}`);
  if (amount !== undefined && amount > 0 && currency) {
    lines.push(`Paid: <b>${formatAmount(amount, currency)}</b>`);
  } else if (eventType === 'trial_start' || eventType === 'trial_cancellation') {
    lines.push('Paid: nothing yet (free trial)');
  }
  if (reason) lines.push(`Reason: ${escapeHtml(reason)}`);

  // Trial context in plain words.
  if (eventType === 'trial_start') {
    lines.push('');
    lines.push('This user started a free trial. No money yet.');
  } else if (eventType === 'trial_conversion') {
    lines.push('');
    lines.push('This user was on a free trial and just paid. 🎯');
  } else if (eventType === 'trial_cancellation') {
    lines.push('');
    lines.push('This user cancelled during the free trial and never paid.');
  }

  lines.push('');
  lines.push(await liveProLine());

  return lines.join('\n');
}

/** "Pro subscribers right now: ..." — per provider, from the APIs. */
export async function liveProLine(): Promise<string> {
  try {
    const counts = await liveProCounts();
    const parts: string[] = [];
    if (counts.revenuecat.available) parts.push(`RevenueCat ${counts.revenuecat.count}`);
    if (counts.polar.available) parts.push(`Polar ${counts.polar.count}`);
    if (counts.paystack.available) parts.push(`Paystack ${counts.paystack.count}`);
    if (!parts.length) return 'Pro subscribers: live count unavailable';
    return `Pro subscribers right now: ${parts.join(' · ')}`;
  } catch {
    return 'Pro subscribers: live count unavailable';
  }
}

/** Format a money amount per currency convention (NGN ₦, USD $, EUR €, GBP £). */
export function formatAmount(amount: number, currency: string): string {
  const symbols: Record<string, string> = { USD: '$', EUR: '€', GBP: '£', NGN: '₦' };
  const symbol = symbols[currency.toUpperCase()] ?? '';
  const value = amount.toLocaleString('en-US', {
    minimumFractionDigits: amount % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  });
  return symbol ? `${symbol}${value}` : `${currency.toUpperCase()} ${value}`;
}
