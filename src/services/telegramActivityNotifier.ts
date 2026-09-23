// src/services/telegramActivityNotifier.ts
/**
 * Telegram Activity Notifier
 *
 * Founder DM when a user creates a course or a quiz. Same contract as the
 * signup/purchase notifiers: fire-and-forget, never throws, clean formatting.
 */

import prisma from '@/config/db/prisma';
import { sendTelegramMessage, escapeHtml } from './telegramBot';
import { eventCountIn } from './telegramAnalytics';

export type ActivityNotificationType = 'course_created' | 'quiz_created';

const TITLES: Record<ActivityNotificationType, string> = {
  course_created: 'New course created',
  quiz_created: 'New quiz created',
};

const EVENT_TYPE = {
  course_created: 'COURSE_CREATED',
  quiz_created: 'QUIZ_CREATED',
} as const;

/**
 * Notify the founder about a user-created course/quiz. Never throws.
 */
export async function notifyTelegramActivity(
  type: ActivityNotificationType,
  userId: string,
  title?: string | null,
): Promise<{ sent: boolean }> {
  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { name: true, email: true, country: true },
    });

    // Today (UTC) count of this activity — cheap founder context.
    const now = new Date();
    const todayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const todayCount = await eventCountIn(EVENT_TYPE[type], todayStart, now);

    const lines: string[] = [];
    lines.push(`<b>${TITLES[type]}</b>`);
    lines.push('');
    if (user) {
      const who = [user.name ? `<b>${escapeHtml(user.name)}</b>` : null, user.email ? `<code>${escapeHtml(user.email)}</code>` : null].filter(Boolean);
      lines.push(who.join(' · ') || 'Unknown user');
      if (user.country && user.country !== 'Unknown') lines.push(`Country: ${escapeHtml(user.country)}`);
    }
    if (title) {
      const label = type === 'course_created' ? 'Course' : 'Quiz';
      lines.push(`${label}: "${escapeHtml(title.slice(0, 80))}"`);
    }
    lines.push('');
    lines.push(`${type === 'course_created' ? 'Courses' : 'Quizzes'} created today: ${todayCount}`);

    const result = await sendTelegramMessage(lines.join('\n'));
    if (result.sent) console.log(`[Telegram Activity] ✅ ${type} by ${user?.email ?? userId}`);
    return result;
  } catch (error: any) {
    console.warn('[Telegram Activity] Notification failed:', error?.message ?? error);
    return { sent: false };
  }
}
