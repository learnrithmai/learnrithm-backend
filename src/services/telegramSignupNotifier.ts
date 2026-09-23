// src/services/telegramSignupNotifier.ts
/**
 * Telegram Signup Notifier
 *
 * Sends the founder a Telegram message on every new signup — email, name,
 * auth method, country and onboarding answers. Purely informational; must
 * never affect the signup flow, so callers fire-and-forget and this module
 * catches everything internally (same contract as the adTracking services).
 *
 * Config comes from telegramBot.ts (TELEGRAM_BOT_TOKEN / TELEGRAM_SIGNUP_CHAT_ID).
 */

import prisma from '@/config/db/prisma';
import { sendTelegramMessage, escapeHtml } from './telegramBot';

/** Re-fetch delay so the background IP→country detection (async on every
 * OAuth path) lands before we read the user — otherwise country reads "Unknown". */
const COUNTRY_SETTLE_DELAY_MS = 4000;

interface SignupNotificationResult {
  sent: boolean;
  error?: string;
}

/**
 * Notify the founder's Telegram chat about a new signup.
 * Never throws — log-only on failure. Safe to call fire-and-forget.
 */
export async function notifyTelegramSignup(userId: string): Promise<SignupNotificationResult> {
  try {
    // Give background post-create updates (country detection) a moment to land.
    await new Promise((resolve) => {
      const t = setTimeout(resolve, COUNTRY_SETTLE_DELAY_MS);
      // Don't hold the process open just for this notification.
      (t as unknown as { unref?: () => void }).unref?.();
    });

    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      return { sent: false, error: `User ${userId} not found` };
    }

    const totalUsers = await prisma.user.count();

    const html = formatSignupMessage(user, totalUsers);

    const result = await sendTelegramMessage(html);
    if (result.sent) console.log(`[Telegram Signup] ✅ Notified for ${user.email}`);
    return result;
  } catch (error: any) {
    console.warn('[Telegram Signup] Notification failed:', error?.message ?? error);
    return { sent: false, error: error?.message ?? String(error) };
  }
}

/** Build the HTML message body. Telegram HTML supports b/i/code/a only. */
function formatSignupMessage(
  user: {
    name: string;
    email: string;
    method: string;
    isVerified: boolean;
    country?: string | null;
    howDidYouFindUs?: string | null;
    whoAreYou?: string | null;
    age?: bigint | null;
    plan: string;
    createdAt: Date | string;
  },
  totalUsers: number,
): string {
  const lines: string[] = [];

  lines.push(`<b>New signup — user #${totalUsers.toLocaleString('en-US')}</b>`);
  lines.push('');
  lines.push(`<b>${escapeHtml(user.name || 'No name')}</b>`);
  lines.push(`<code>${escapeHtml(user.email)}</code>`);
  lines.push(`Signed up via: ${escapeHtml(user.method)}${user.isVerified ? ' (verified)' : ' (not verified yet)'}`);
  if (user.country && user.country !== 'Unknown') {
    lines.push(`Country: ${escapeHtml(user.country)}`);
  }
  if (user.whoAreYou) lines.push(`They are a: ${escapeHtml(user.whoAreYou)}`);
  if (user.howDidYouFindUs) lines.push(`Found us via: ${escapeHtml(user.howDidYouFindUs)}`);
  if (user.age !== null && user.age !== undefined) lines.push(`Age: ${user.age.toString()}`);
  lines.push(`Plan: ${escapeHtml(user.plan)}`);
  lines.push('');
  lines.push(`${new Date(user.createdAt).toISOString().replace('T', ' ').slice(0, 16)} UTC`);

  return lines.join('\n');
}
