/**
 * Founder alert channel (Telegram). Never throws, globally rate-limited
 * (30/hour, then one "N alerts suppressed" note), and respects /mute —
 * except recoveries, which always go out so an unmute never hides a fix.
 *
 * Target chat: TELEGRAM_ALERTS_CHAT_ID, falling back to TELEGRAM_SIGNUP_CHAT_ID.
 */
import { sendTelegramMessage } from '@/services/telegramBot';
import { MuteState, RateLimiter } from './alertCore';

export const alertLimiter = new RateLimiter(30, 60 * 60_000);
export const muteState = new MuteState();

export function alertsChatId(): string | undefined {
  return process.env.TELEGRAM_ALERTS_CHAT_ID || process.env.TELEGRAM_SIGNUP_CHAT_ID;
}

export type AlertKind = 'alert' | 'recovery';

/** Fire-and-forget: callers never await this in a request path. */
export function sendAlert(text: string, kind: AlertKind = 'alert'): void {
  void sendAlertAsync(text, kind).catch(() => undefined);
}

export async function sendAlertAsync(text: string, kind: AlertKind = 'alert'): Promise<boolean> {
  try {
    const now = Date.now();
    if (!process.env.TELEGRAM_BOT_TOKEN || !alertsChatId()) return false;
    if (!muteState.shouldSend(kind, now)) return false;
    if (!alertLimiter.allow(now)) return false;
    const suppressed = alertLimiter.takeSuppressed();
    const body = suppressed > 0 ? `${text}\n\n<i>(${suppressed} alerts suppressed by the hourly cap)</i>` : text;
    const res = await sendTelegramMessage(body.slice(0, 4000), { chatId: alertsChatId() });
    return res.sent;
  } catch {
    return false;
  }
}
