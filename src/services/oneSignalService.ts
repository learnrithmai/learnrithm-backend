/**
 * OneSignal Push Notification Service
 *
 * Centralized service for sending push notifications via OneSignal REST API.
 * Handles user targeting, device management, and notification routing.
 *
 * NOTE: For new code, prefer using notificationRouter.sendNotification() which
 * routes to Expo first with OneSignal fallback. The functions below are maintained
 * for backward compatibility.
 */

import axios from 'axios';
import { sendNotification as routerSendNotification, NotificationType } from './notificationRouter';
import { wasUserRecentlyPolling } from './jobs/pollPresence';

/**
 * OneSignal REST API Configuration
 */
const ONESIGNAL_API_BASE_URL = 'https://onesignal.com/api/v1/notifications';

// Get OneSignal credentials safely
const ONESIGNAL_REST_API_KEY = process.env.ONESIGNAL_REST_API_KEY || '';
const ONESIGNAL_APP_ID = process.env.ONESIGNAL_APP_ID || '';

const ONESIGNAL_API_HEADERS = {
  'Content-Type': 'application/json',
  'Authorization': `Basic ${ONESIGNAL_REST_API_KEY}`,
};

/**
 * Notification targeting strategies
 */
export type NotificationTarget = {
  type: 'user' | 'player_id' | 'segment' | 'all';
  // For user targeting
  externalUserIds?: string[];
  // For device targeting
  playerIds?: string[];
  // For segment targeting
  segments?: string[];
  // For all users
  includeAll?: boolean;
};

/**
 * Notification data payload for deep linking
 */
export interface NotificationData {
  type: 'course' | 'quiz' | 'streak_reminder' | 'streak_milestone' | 'limit_warning' | 'limit_reached' | 'welcome_pro';
  courseId?: string;
  quizId?: string;
  days?: number;
  limitType?: string;
}

/**
 * Push notification request
 */
export interface PushNotificationRequest {
  title: string;
  message: string;
  target: NotificationTarget;
  data?: NotificationData;
  subtitle?: string;
  badgeCount?: number;
  sound?: string;
}

/**
 * Send a push notification to users
 *
 * @param {PushNotificationRequest} notification - The notification details
 * @returns {Promise<{success: boolean, error?: string}>}
 */
export async function sendPushNotification(
  notification: PushNotificationRequest
): Promise<{ success: boolean; error?: string }> {
  try {
    // Check if OneSignal is configured
    if (!ONESIGNAL_APP_ID || !ONESIGNAL_REST_API_KEY) {
      console.warn('[OneSignal] OneSignal not configured - skipping notification');
      return {
        success: false,
        error: 'OneSignal not configured - missing API credentials'
      };
    }

    const { title, message, target, data, subtitle, badgeCount, sound } = notification;

    // Build the OneSignal API request
    const oneSignalPayload = {
      app_id: ONESIGNAL_APP_ID,
      headings: { en: title },
      contents: { en: message },
      ...(subtitle && { subtitle: { en: subtitle } }),
      ...(data && { data }),
      ...(badgeCount !== undefined && { ios_badgeCount: badgeCount }),
      ...(sound && { ios_sound: sound }),

      // Targeting strategy
      include_external_user_ids: target.type === 'user' && target.externalUserIds ? target.externalUserIds : undefined,
      include_player_ids: target.type === 'player_id' && target.playerIds ? target.playerIds : undefined,
      included_segments: target.type === 'segment' && target.segments ? target.segments : undefined,
      include_all: target.type === 'all' ? true : undefined,
    };

    console.log('[OneSignal] Sending push notification:', {
      title,
      target: target.type,
      userIds: target.externalUserIds || target.playerIds,
      segments: target.segments,
      data,
    });

    const response = await axios.post(ONESIGNAL_API_BASE_URL, oneSignalPayload, {
      headers: ONESIGNAL_API_HEADERS,
      timeout: 10000, // 10 second timeout
    });

    console.log('[OneSignal] Push notification sent successfully:', response.data);
    return { success: true };
  } catch (error: any) {
    console.error('[OneSignal] Failed to send push notification:', {
      error: error.message,
      notification,
      response: error.response?.data,
    });
    // Don't throw error - allow main request to continue
    return {
      success: false,
      error: error.message || 'Failed to send push notification',
    };
  }
}

/**
 * Send notification to specific user by external user ID
 */
export async function sendNotificationToUser(
  externalUserId: string,
  title: string,
  message: string,
  data?: NotificationData
): Promise<{ success: boolean; error?: string }> {
  return sendPushNotification({
    title,
    message,
    target: {
      type: 'user',
      externalUserIds: [externalUserId],
    },
    data,
  });
}

/**
 * Send notification to specific users by external user IDs
 */
export async function sendNotificationToUsers(
  externalUserIds: string[],
  title: string,
  message: string,
  data?: NotificationData
): Promise<{ success: boolean; error?: string }> {
  return sendPushNotification({
    title,
    message,
    target: {
      type: 'user',
      externalUserIds,
    },
    data,
  });
}

/**
 * Send notification to specific device by player ID
 */
export async function sendNotificationToDevice(
  playerId: string,
  title: string,
  message: string,
  data?: NotificationData
): Promise<{ success: boolean; error?: string }> {
  return sendPushNotification({
    title,
    message,
    target: {
      type: 'player_id',
      playerIds: [playerId],
    },
    data,
  });
}

/**
 * Send notification to all users in a segment
 */
export async function sendNotificationToSegment(
  segment: string,
  title: string,
  message: string,
  data?: NotificationData
): Promise<{ success: boolean; error?: string }> {
  return sendPushNotification({
    title,
    message,
    target: {
      type: 'segment',
      segments: [segment],
    },
    data,
  });
}

/**
 * Send notification to all users
 */
export async function sendNotificationToAll(
  title: string,
  message: string,
  data?: NotificationData
): Promise<{ success: boolean; error?: string }> {
  return sendPushNotification({
    title,
    message,
    target: {
      type: 'all',
    },
    data,
  });
}

/**
 * Course generation complete notification (COURSE_READY).
 *
 * Delivered over Expo to every active device via notificationRouter. Skipped
 * when the learner polled a generation job in the last ~20s — the app is on
 * screen and shows the course directly (same rule as backgroundJobs).
 * Data: { type: "course", courseId } — the app routes the tap to the course.
 */
export async function notifyCourseGenerated(
  userId: string,
  courseId: string,
  courseTitle: string
): Promise<{ sent: boolean; skipped?: 'on_screen' }> {
  if (wasUserRecentlyPolling(userId)) return { sent: false, skipped: 'on_screen' };

  const title = (courseTitle || '').trim().slice(0, 80);
  const result = await routerSendNotification(
    NotificationType.COURSE_READY,
    userId,
    'Your course is ready 🎉',
    title ? `${title} is ready. Tap to start your first lesson.` : 'Tap to start your first lesson.',
    {
      type: 'course',
      courseId,
    }
  );

  if (!result.success) {
    console.error('[Push] Course notification failed:', result.error);
  }
  return { sent: result.success };
}

/**
 * Quiz generation complete notification
 * Uses notificationRouter for Expo-first delivery with OneSignal fallback
 */
export async function notifyQuizGenerated(
  userId: string,
  quizId: string,
  quizTopic: string
): Promise<void> {
  const result = await routerSendNotification(
    NotificationType.QUIZ_READY,
    userId,
    'Your quiz is ready!',
    `${quizTopic} - Test yourself now`,
    {
      type: 'quiz',
      quizId,
    }
  );

  if (!result.success) {
    console.error('[OneSignal] Quiz notification failed:', result.error);
  }
}

// Removed: notifyStreakReminder / notifyStreakMilestone. They had zero callers
// and carried exactly the voice the notification engine bans ("Don't break
// your streak! 🔥" guilt copy). Streak notifications flow exclusively through
// the engine (services/notifications) — see sendImmediateNotification for
// event-driven streak moments.

/**
 * Free plan limit approaching notification
 */
export async function notifyLimitApproaching(
  userId: string,
  limitType: string,
  percentage: number
): Promise<void> {
  await sendNotificationToUser(
    userId,
    `Free plan limit approaching`,
    `You've used ${percentage}% of your free ${limitType}. Upgrade to Pro for unlimited access.`,
    {
      type: 'limit_warning',
      limitType,
    }
  );
}

/**
 * Free plan limit reached notification
 */
export async function notifyLimitReached(
  userId: string,
  limitType: string
): Promise<void> {
  await sendNotificationToUser(
    userId,
    "You've reached your free plan limit",
    `Upgrade to Pro to continue with unlimited ${limitType}.`,
    {
      type: 'limit_reached',
      limitType,
    }
  );
}

/**
 * Welcome to Pro notification (Gen Z style)
 */
export async function notifyWelcomePro(userId: string): Promise<void> {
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

  await sendNotificationToUser(
    userId,
    randomMessage.title,
    randomMessage.message,
    {
      type: 'welcome_pro',
    }
  );
}

/**
 * Re-engagement notification for inactive users
 */
export async function notifyInactiveUser(userId: string, daysInactive: number): Promise<void> {
  await sendNotificationToUser(
    userId,
    "We miss you!",
    `You haven't studied in ${daysInactive} days. Come back and continue your learning journey!`,
    {
      type: 'streak_reminder',
    }
  );
}

/**
 * Register Expo token with OneSignal for marketing campaigns
 * This allows OneSignal to send notifications to Expo devices
 */
export async function registerExpoTokenWithOneSignal(
  externalUserId: string,
  expoToken: string,
  platform: string
): Promise<{success: boolean; error?: string}> {
  try {
    await axios.post(
      'https://onesignal.com/api/v1/players',
      {
        app_id: ONESIGNAL_APP_ID,
        device_type: platform === 'ios' ? 0 : 1, // 0 for iOS, 1 for Android
        identifier: expoToken, // Use Expo token as device identifier
        external_user_id: externalUserId, // Link to your user ID
        notification_types: 1, // Enable notifications
        // Store metadata for debugging
        tags: {
          platform: platform,
          token_source: 'expo_notifications',
          app: 'learnrithm',
          registered_at: new Date().toISOString()
        }
      },
      {
        headers: {
          'Authorization': `Basic ${ONESIGNAL_REST_API_KEY}`,
          'Content-Type': 'application/json'
        }
      }
    );

    return { success: true };
  } catch (error: any) {
    console.error('[OneSignal] Registration failed:', error);
    return { success: false, error: error.message };
  }
}