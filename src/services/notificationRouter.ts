/**
 * notificationRouter.ts
 *
 * Expo-only notification router.
 *
 * The old multi-provider router (Expo + OneSignal fallback) is gone — Learnrithm
 * standardizes on Expo push. This module is now a thin gate that:
 *   1. loads the user's notification preference + Expo token,
 *   2. bails cleanly when notifications are disabled or there's no token,
 *   3. delegates the actual send to `expoNotificationService.sendExpoNotification`.
 *
 * The legacy `NotificationType` enum is RE-EXPORTED (not redefined) from
 * `@/notifications/constants` so existing callers that import it from here —
 * notificationsAdmin, oneSignalService, streakService, adminProfile — keep
 * compiling unchanged.
 *
 * `service` ∈ 'expo' | 'no_token' | 'disabled'.
 */
import prisma from '@/config/db/prisma';
import { NotificationType } from '@/notifications/constants';
import { sendExpoNotification } from './expoNotificationService';

// Re-export so `import { NotificationType } from '@/services/notificationRouter'`
// keeps working across the codebase. Do NOT redefine — constants.ts owns it.
export { NotificationType };

interface NotificationResult {
  success: boolean;
  service: 'expo' | 'no_token' | 'disabled';
  error?: string;
}

/**
 * Send a notification to a user over Expo.
 *
 * `type` is accepted for backward-compat with existing callers that pass a
 * `NotificationType`; the Expo-only router no longer branches on it (no
 * per-type routing table, no OneSignal fallback). Preference + token presence
 * are the only gates.
 *
 * Never throws to the caller — provider failures land in `error`.
 */
export async function sendNotification(
  type: NotificationType,
  userId: string,
  title: string,
  message: string,
  data?: Record<string, unknown>
): Promise<NotificationResult> {
  // Accepted but unused: the router is Expo-only and does not branch on type.
  void type;

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      expoPushToken: true,
      notificationsEnabled: true
    }
  });

  // Global kill-switch: user opted out (or doesn't exist). Not an error.
  if (!user || !user.notificationsEnabled) {
    return { success: false, service: 'disabled', error: 'Notifications disabled' };
  }

  // No Expo token registered → nothing to send to. Caller may surface soft UI.
  if (!user.expoPushToken) {
    return { success: false, service: 'no_token', error: 'No Expo push token for user' };
  }

  const result = await sendExpoNotification(user.expoPushToken, title, message, data);
  return {
    success: result.success,
    service: 'expo',
    error: result.success ? undefined : result.errorMessage
  };
}
