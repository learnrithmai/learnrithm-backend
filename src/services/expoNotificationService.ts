import axios from 'axios';
import prisma from '../config/db/prisma';

/**
 * Validate Expo token format
 * Tokens must match: ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]
 */
export function validateExpoToken(token: string): boolean {
  // Expo tokens must match format: ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]
  // Minimum 20 characters (can be longer)
  const EXPO_TOKEN_PATTERN = /^ExponentPushToken\[([A-Za-z0-9]{20,})\]$/;
  return EXPO_TOKEN_PATTERN.test(token);
}

/**
 * Send notification via Expo push service
 */
export async function sendExpoNotification(
  expoToken: string,
  title: string,
  message: string,
  data?: any
): Promise<{ success: boolean; error?: string; code?: string; receiptId?: string; retryable?: boolean }> {
  // Validate token format before sending
  if (!validateExpoToken(expoToken)) {
    return {
      success: false,
      error: 'Invalid Expo token format',
      code: 'INVALID_TOKEN'
    };
  }

  try {
    const response = await axios.post(
      'https://exp.host/--/api/v2/push/send',
      {
        to: expoToken,
        sound: 'default',
        title: title,
        body: message,
        data: data
      },
      { timeout: 10000 }
    );

    // Check for Expo-specific top-level errors. Per Expo docs, a non-empty
    // `errors` array means the ENTIRE request failed (malformed payload, auth,
    // etc.). Per-ticket failures live under each push ticket's `details` —
    // those are surfaced below.
    if (Array.isArray(response.data?.errors) && response.data.errors.length > 0) {
      const errorStr = String(response.data.errors[0] ?? '');
      if (errorStr.includes('DeviceNotRegistered')) {
        return {
          success: false,
          error: 'Device not registered',
          code: 'INVALID_DEVICE'
        };
      }
      return {
        success: false,
        error: errorStr || 'Expo push request rejected',
        code: 'EXPO_ERROR',
        retryable: true
      };
    }

    // The push ticket is the per-recipient status. A `status` field of
    // 'error' means this specific message didn't queue (bad token, rate
    // limit, etc.). Treat it as a failure so callers can prune dead tokens.
    const ticket = Array.isArray(response.data?.data) ? response.data.data[0] : response.data;
    if (ticket && ticket.status === 'error') {
      const ticketErr = String(ticket.message ?? ticket.errors?.[0] ?? 'Expo push ticket failed');
      const code = ticketErr.includes('DeviceNotRegistered') ? 'INVALID_DEVICE' : 'EXPO_ERROR';
      return {
        success: false,
        error: ticketErr,
        code,
        retryable: code !== 'INVALID_DEVICE'
      };
    }

    return { success: true, receiptId: ticket?.id };
  } catch (error: any) {
    return {
      success: false,
      error: error.message,
      retryable: true
    };
  }
}

/**
 * Send notifications to multiple users
 */
export async function sendExpoNotificationToUsers(
  userIds: string[],
  title: string,
  message: string,
  data?: any
): Promise<{ success: boolean; sent: number; failed: number }> {
  // Empty input is a no-op, not a failure — callers (e.g., announce-to-cohort)
  // legitimately have zero recipients when a class is empty. Reporting
  // success=false would falsely suggest something went wrong.
  if (!Array.isArray(userIds) || userIds.length === 0) {
    return { success: true, sent: 0, failed: 0 };
  }

  const results = await Promise.allSettled(
    userIds.map(async (userId) => {
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { expoPushToken: true }
      });

      if (!user?.expoPushToken || !validateExpoToken(user.expoPushToken)) {
        return Promise.reject({ userId, error: 'Invalid token' });
      }

      return sendExpoNotification(user.expoPushToken, title, message, data);
    })
  );

  const sent = results.filter(r => r.status === 'fulfilled' && r.value.success).length;
  const failed = results.length - sent;

  return { success: sent > 0, sent, failed };
}

/**
 * Send Pro upgrade notification via Expo (Gen Z style)
 */
export async function sendExpoProUpgradeNotification(
  userId: string
): Promise<{ success: boolean; error?: string }> {

  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { expoPushToken: true }
    });

    if (!user?.expoPushToken) {
      return { success: false, error: 'No Expo token found for user' };
    }

    if (!validateExpoToken(user.expoPushToken)) {
      return { success: false, error: 'Invalid Expo token format' };
    }

    // Array of celebratory Gen Z messages for variety
    const genZMessages = [
      {
        title: '🎉 WELCOME TO PRO LEVEL!',
        message: 'You just unlocked unlimited learning! No cap, you\'re absolutely crushing it! Let\'s gooo! 🔥'
      },
      {
        title: '💪 BOSS MOVE! Pro activated',
        message: 'Unlimited quizzes, unlimited courses, zero limits. You\'re lowkey unstoppable now! 🚀'
      },
      {
        title: '⚡ LEVEL UP COMPLETE!',
        message: 'Pro status secured! Time to absolutely slay your learning journey! Let\'s get it! 🌟'
      },
      {
        title: '🔓 UNLIMITED POWER!',
        message: 'No more limits, just pure learning freedom. You chose wisely, fam! 💫'
      },
      {
        title: '🏆 PRO PLAYER MOMENT!',
        message: 'Welcome to the big leagues! You just invested in yourself - that\'s a major W! 🎯'
      }
    ];

    // Pick a random message for variety
    const randomMessage = genZMessages[Math.floor(Math.random() * genZMessages.length)];

    const result = await sendExpoNotification(
      user.expoPushToken,
      randomMessage.title,
      randomMessage.message,
      { type: 'welcome_pro' }
    );

    return result;
  } catch (error: any) {
    return { success: false, error: error.message };
  }
}

/**
 * Send subscription cancellation notification via Expo (Gen Z style)
 */
export async function sendExpoSubscriptionCancellationNotification(
  userId: string,
  expirationDate?: Date
): Promise<{ success: boolean; error?: string }> {

  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { expoPushToken: true, subscriptionExpiresAt: true }
    });

    if (!user?.expoPushToken) {
      return { success: false, error: 'No Expo token found for user' };
    }

    if (!validateExpoToken(user.expoPushToken)) {
      return { success: false, error: 'Invalid Expo token format' };
    }

    // Use the provided expiration date or fall back to user's current expiration
    const expiryDate = expirationDate || user.subscriptionExpiresAt;
    const formatDate = expiryDate ? new Date(expiryDate).toLocaleDateString() : 'soon';

    // Conversion-focused messages with 50% discount offer
    const cancellationMessages = [
      {
        title: 'Wait! We\'ll give you 50% OFF! 💰',
        message: `Unlimited access until ${formatDate}. Reactivate now for HALF PRICE! Limited time! 🔥`
      },
      {
        title: 'Don\'t leave! 50% discount inside! 🎯',
        message: `Your Pro perks continue until ${formatDate}. Come back for 50% OFF - today only! 💪`
      },
      {
        title: 'Exclusive: 50% OFF to keep your streak! 📈',
        message: `Pro access until ${formatDate}. Re-activate now for half price! Don't miss this deal! 🚀`
      },
      {
        title: 'Last chance: 50% OFF Pro renewal! 💫',
        message: `Keep Pro until ${formatDate}. Upgrade NOW for 50% OFF! Limited time offer! 🎯`
      }
    ];

    const randomMessage = cancellationMessages[Math.floor(Math.random() * cancellationMessages.length)];

    const result = await sendExpoNotification(
      user.expoPushToken,
      randomMessage.title,
      randomMessage.message,
      { type: 'subscription_cancelled', expirationDate: expiryDate?.toISOString() }
    );

    return result;
  } catch (error: any) {
    return { success: false, error: error.message };
  }
}

/**
 * Send subscription expiration notification via Expo (Gen Z style)
 */
export async function sendExpoSubscriptionExpirationNotification(
  userId: string
): Promise<{ success: boolean; error?: string }> {

  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { expoPushToken: true }
    });

    if (!user?.expoPushToken) {
      return { success: false, error: 'No Expo token found for user' };
    }

    if (!validateExpoToken(user.expoPushToken)) {
      return { success: false, error: 'Invalid Expo token format' };
    }

    // High-conversion urgency messages with 50% discount offer
    const expirationMessages = [
      {
        title: 'Your Pro expired! But we\'ve got 50% OFF! 💰',
        message: 'Come back for HALF PRICE! Limited time only. Don\'t miss this deal! 🔥'
      },
      {
        title: 'Pro expired? 50% discount to return! 🚀',
        message: 'Get Pro back for HALF PRICE! Re-activate now and keep crushing it! 💪'
      },
      {
        title: 'Come back! 50% OFF Pro right now! 📈',
        message: 'Your momentum is waiting! Re-join for 50% OFF - today only! 🎯'
      },
      {
        title: 'We miss you! 50% OFF to return! 💫',
        message: 'Pro members win 3x more. Get back for HALF PRICE! Limited time! ⚡'
      }
    ];

    const randomMessage = expirationMessages[Math.floor(Math.random() * expirationMessages.length)];

    const result = await sendExpoNotification(
      user.expoPushToken,
      randomMessage.title,
      randomMessage.message,
      { type: 'subscription_expired' }
    );

    return result;
  } catch (error: any) {
    return { success: false, error: error.message };
  }
}

/**
 * Send XP / level-up push notification via Expo.
 *
 * Fires server-side after a quiz grants XP. Caller MUST invoke this
 * non-blocking (`.catch(log)`) — push delivery never gates the API response.
 *
 * Data payload uses `type: 'xp_earned' | 'level_up'` so the client can route
 * to the appropriate UI (confetti for level-up, toast for plain XP).
 */
export async function sendXpNotification(
  userId: string,
  payload: { xpEarned: number; leveledUp: boolean; newLevel: number }
): Promise<{ success: boolean; error?: string }> {
  try {
    // Guard: caller passes user.id from a Prisma row; if it's somehow
    // null/empty (deleted user mid-flight, JWT subject mismatch), bail
    // silently rather than querying with an invalid key.
    if (!userId || typeof userId !== 'string') {
      return { success: false, error: 'No userId provided' };
    }
    // Clamp payload: negative XP / level values produce nonsensical copy
    // ("+0 XP earned!", "Level -3 reached!"). Validate before composing.
    const xpEarned = Math.max(0, Math.floor(payload?.xpEarned ?? 0));
    const newLevel = Math.max(1, Math.floor(payload?.newLevel ?? 1));
    const leveledUp = !!payload?.leveledUp;

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { expoPushToken: true },
    });

    if (!user?.expoPushToken) {
      return { success: false, error: 'No Expo token found for user' };
    }
    if (!validateExpoToken(user.expoPushToken)) {
      return { success: false, error: 'Invalid Expo token format' };
    }

    const title = leveledUp
      ? `🏆 Level ${newLevel} reached!`
      : `+${xpEarned} XP earned!`;
    const message = leveledUp
      ? `You leveled up to Level ${newLevel}! Keep the streak going 🔥`
      : `Nice work — you earned ${xpEarned} XP. Keep it up!`;

    const result = await sendExpoNotification(user.expoPushToken, title, message, {
      type: leveledUp ? 'level_up' : 'xp_earned',
      xpEarned,
      newLevel,
    });

    return result;
  } catch (error: any) {
    return { success: false, error: error.message };
  }
}

/**
 * Send streak-extended / milestone push notification.
 *
 * Fires server-side after a quiz, lesson, or daily-login advances the user's
 * day-streak. Caller MUST invoke non-blocking (`.catch(log)`) — push delivery
 * never gates the API response.
 *
 * Delivery is routed via `notificationRouter` (Expo-first with a OneSignal
 * fallback) using `NotificationType.STREAK_MILESTONE`; milestone vs. regular
 * copy is decided here. `notificationRouter` imports this module, so it is
 * loaded lazily inside the function to avoid a circular top-level import.
 */
export async function sendStreakExtendedNotification(
  userId: string,
  payload: { newStreak: number; previousStreak: number; isMilestone: boolean }
): Promise<{ success: boolean; error?: string }> {
  try {
    // Guard: a null/empty userId would query the router with an invalid key
    // and may surface as an opaque Prisma or router error downstream. Bail
    // early with a descriptive code; the caller (fire-and-forget) will log.
    if (!userId || typeof userId !== 'string') {
      return { success: false, error: 'No userId provided' };
    }
    // Clamp payload: negative/NaN streak values produce nonsensical copy
    // ("🔥 NaN-Day Streak!"). Streak counts are always integers >= 0.
    const newStreak = Math.max(0, Math.floor(payload?.newStreak ?? 0));
    const previousStreak = Math.max(0, Math.floor(payload?.previousStreak ?? 0));
    const isMilestone = !!payload?.isMilestone && newStreak > 0;

    // If the streak didn't actually advance (e.g., idempotent same-day call),
    // don't spam a notification — the spec says this fires only on `extended`.
    if (newStreak <= previousStreak) {
      return { success: false, error: 'Streak did not advance' };
    }

    const title = isMilestone
      ? `🔥 ${newStreak}-Day Streak!`
      : `🔥 Streak extended!`;
    const message = isMilestone
      ? `🔥 ${newStreak}-Day Streak! You're on fire!`
      : `🔥 Streak extended to ${newStreak} days!`;

    // Lazy import — notificationRouter imports `* as expoService` from here,
    // so a static top-level import would form a cycle. Loaded at call time.
    const { sendNotification, NotificationType } = await import(
      './notificationRouter.js'
    );
    const result = await sendNotification(
      NotificationType.STREAK_MILESTONE,
      userId,
      title,
      message,
      {
        type: isMilestone ? 'streak_milestone' : 'streak_extended',
        streak: newStreak,
      }
    );
    return { success: result.success, error: result.error };
  } catch (error: any) {
    return { success: false, error: error.message };
  }
}

/**
 * Send billing issue notification via Expo (Gen Z style)
 */
export async function sendExpoBillingIssueNotification(
  userId: string
): Promise<{ success: boolean; error?: string }> {

  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { expoPushToken: true }
    });

    if (!user?.expoPushToken) {
      return { success: false, error: 'No Expo token found for user' };
    }

    if (!validateExpoToken(user.expoPushToken)) {
      return { success: false, error: 'Invalid Expo token format' };
    }

    // High-urgency messages that create fear of missing out and prompt immediate action
    const billingIssueMessages = [
      {
        title: 'Your Pro access is at RISK! ⚠️',
        message: 'Payment failed! Fix it NOW or lose unlimited courses and quizzes! 🚨'
      },
      {
        title: 'Don\'t let a glitch kill your streak! 🔥',
        message: 'Update payment ASAP! Your Pro momentum is too valuable to lose! 💳'
      },
      {
        title: 'Action required: Payment issue! 🚨',
        message: '3 days to fix or lose Pro! You\'re too close to greatness to quit! 💪'
      },
      {
        title: 'Payment alert: Pro access in danger! 😱',
        message: 'Quick fix needed! Don\'t break your learning streak over a payment issue! ⚡'
      }
    ];

    const randomMessage = billingIssueMessages[Math.floor(Math.random() * billingIssueMessages.length)];

    const result = await sendExpoNotification(
      user.expoPushToken,
      randomMessage.title,
      randomMessage.message,
      { type: 'billing_issue' }
    );

    return result;
  } catch (error: any) {
    return { success: false, error: error.message };
  }
}
