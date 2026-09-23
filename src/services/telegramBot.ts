// src/services/telegramBot.ts
/**
 * Telegram Bot Core
 *
 * Shared plumbing for every Telegram founder-notification feature
 * (signup notifier, purchase alerts, digests, bot commands). Resolves the
 * bot credentials once, exposes a never-throws HTML send, and small format
 * helpers. Pure transport — no product logic lives here.
 *
 * Config (FORWARD_ENV in cloudflare/container.ts; secrets via wrangler):
 *   TELEGRAM_BOT_TOKEN      — bot token from @BotFather
 *   TELEGRAM_SIGNUP_CHAT_ID — founder chat that has /start'ed the bot
 */

export interface TelegramSendResult {
  sent: boolean;
  error?: string;
}

interface TelegramSendOptions {
  /** Override target chat; defaults to TELEGRAM_SIGNUP_CHAT_ID. */
  chatId?: string;
  /** Send a photo by URL instead of a text message. */
  photoUrl?: string;
  /** Attach an inline keyboard to a text message. */
  replyMarkup?: unknown;
}

export function telegramConfigured(): boolean {
  return Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_SIGNUP_CHAT_ID);
}

export function founderChatId(): string | undefined {
  return process.env.TELEGRAM_SIGNUP_CHAT_ID;
}

/**
 * Send an HTML message (or photo) to Telegram. Never throws — errors are
 * logged and returned, so callers can fire-and-forget safely.
 */
export async function sendTelegramMessage(
  text: string,
  options: TelegramSendOptions = {},
): Promise<TelegramSendResult> {
  const { chatId, photoUrl, replyMarkup } = options;
  try {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    const targetChat = chatId ?? process.env.TELEGRAM_SIGNUP_CHAT_ID;

    if (!token || !targetChat) {
      return { sent: false, error: 'Missing TELEGRAM_BOT_TOKEN or TELEGRAM_SIGNUP_CHAT_ID' };
    }

    const endpoint = photoUrl
      ? `https://api.telegram.org/bot${token}/sendPhoto`
      : `https://api.telegram.org/bot${token}/sendMessage`;

    const body: Record<string, unknown> = { chat_id: targetChat };
    if (photoUrl) {
      body.photo = photoUrl;
      body.caption = text.slice(0, 1024); // Telegram photo caption limit
      body.parse_mode = 'HTML';
    } else {
      body.text = text;
      body.parse_mode = 'HTML';
      body.disable_web_page_preview = true;
    }
    if (replyMarkup) body.reply_markup = replyMarkup;

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      console.warn(`[Telegram] Send failed: ${res.status} ${errBody.slice(0, 200)}`);
      return { sent: false, error: `Telegram API ${res.status}` };
    }

    return { sent: true };
  } catch (error: any) {
    console.warn('[Telegram] Send error:', error?.message ?? error);
    return { sent: false, error: error?.message ?? String(error) };
  }
}

/** Telegram HTML supports only b/i/u/s/code/a/pre — escape everything else. */
export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Format a delta as a signed percentage with trend emoji, e.g. "↑ 12%". */
export function trendPercent(current: number, previous: number): string {
  if (!previous) return current > 0 ? '↑ new' : '—';
  const pct = Math.round(((current - previous) / previous) * 100);
  if (pct === 0) return '→ 0%';
  return pct > 0 ? `↑ ${pct}%` : `↓ ${Math.abs(pct)}%`;
}

/**
 * Human plan name from a product id / plan type. Product ids look like
 * "learnrithm_pro_monthly_099" or "rc_weekly_trial" — the founder should read
 * "Weekly plan", not the raw id.
 */
export function friendlyPlanName(product?: string | null, planType?: string | null): string | null {
  const raw = `${product ?? ''} ${planType ?? ''}`.toLowerCase();
  if (!raw.trim()) return null;

  let period: string | null = null;
  if (/week/.test(raw)) period = 'Weekly';
  else if (/month/.test(raw)) period = 'Monthly';
  else if (/year|annual/.test(raw)) period = 'Yearly';
  else if (/lifetime|forever/.test(raw)) period = 'Lifetime';

  if (period) return `${period} plan`;
  if (/trial/.test(raw)) return 'Trial plan';

  // Fallback: title-case the product id without vendor noise.
  const cleaned = (product ?? '')
    .replace(/[_-]+/g, ' ')
    .replace(/\b(pro|learnrithm|rc|polar|paystack|iap)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return planType ? String(planType) : null;
  return cleaned.replace(/\b\w/g, (c) => c.toUpperCase());
}
