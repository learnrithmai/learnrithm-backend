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

    // Check for Expo-specific errors
    if (response.data.errors?.length > 0) {
      const error = response.data.errors[0];
      if (error.includes('DeviceNotRegistered')) {
        return {
          success: false,
          error: 'Device not registered',
          code: 'INVALID_DEVICE'
        };
      }
    }

    return { success: true, receiptId: response.data.id };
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

    const isLevelUp = payload.leveledUp;
    const title = isLevelUp
      ? `🏆 Level ${payload.newLevel} reached!`
      : `+${payload.xpEarned} XP earned!`;
    const message = isLevelUp
      ? `You leveled up to Level ${payload.newLevel}! Keep the streak going 🔥`
      : `Nice work — you earned ${payload.xpEarned} XP. Keep it up!`;

    const result = await sendExpoNotification(user.expoPushToken, title, message, {
      type: isLevelUp ? 'level_up' : 'xp_earned',
      xpEarned: payload.xpEarned,
      newLevel: payload.newLevel,
    });

    return result;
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
