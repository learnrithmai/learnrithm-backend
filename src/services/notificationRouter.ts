import prisma from '@/config/db/prisma';
import * as expoService from './expoNotificationService';
import * as oneSignalService from './oneSignalService';

export enum NotificationType {
  COURSE_READY = 'course_ready',
  QUIZ_READY = 'quiz_ready',
  STREAK_REMINDER = 'streak_reminder',
  STREAK_MILESTONE = 'streak_milestone',
  LIMIT_WARNING = 'limit_warning',
  LIMIT_REACHED = 'limit_reached',
  WELCOME_PRO = 'welcome_pro',
  MARKETING_CAMPAIGN = 'marketing_campaign'
}

interface NotificationRoute {
  service: 'expo' | 'onesignal';
  fallback: 'onesignal' | null;
  priority: number;
}

// Explicit routing configuration
const NOTIFICATION_ROUTES: Record<NotificationType, NotificationRoute> = {
  [NotificationType.MARKETING_CAMPAIGN]: {
    service: 'onesignal',
    fallback: null,
    priority: 1
  },
  [NotificationType.COURSE_READY]: {
    service: 'expo',
    fallback: 'onesignal',
    priority: 2
  },
  [NotificationType.QUIZ_READY]: {
    service: 'expo',
    fallback: 'onesignal',
    priority: 2
  },
  [NotificationType.STREAK_REMINDER]: {
    service: 'expo',
    fallback: 'onesignal',
    priority: 2
  },
  [NotificationType.STREAK_MILESTONE]: {
    service: 'expo',
    fallback: 'onesignal',
    priority: 2
  },
  [NotificationType.LIMIT_WARNING]: {
    service: 'expo',
    fallback: null,
    priority: 3
  },
  [NotificationType.LIMIT_REACHED]: {
    service: 'expo',
    fallback: null,
    priority: 3
  },
  [NotificationType.WELCOME_PRO]: {
    service: 'expo',
    fallback: null,
    priority: 3
  }
};

interface NotificationResult {
  success: boolean;
  service: string;
  error?: string;
}

/**
 * Send notification with intelligent routing
 * Routes notifications to Expo or OneSignal based on type and user preferences
 * Includes fallback mechanism for reliability
 */
export async function sendNotification(
  type: NotificationType,
  userId: string,
  title: string,
  message: string,
  data?: any
): Promise<NotificationResult> {

  // Fetch user with notification preferences
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      expoPushToken: true,
      oneSignalEnabled: true,
      notificationsEnabled: true
    }
  });

  // Check if user exists and has notifications enabled
  if (!user || !user.notificationsEnabled) {
    return { success: false, service: 'none', error: 'Notifications disabled' };
  }

  const route = NOTIFICATION_ROUTES[type];
  let result;

  // Route to Expo if configured for this notification type
  if (route.service === 'expo' && user.expoPushToken) {
    result = await expoService.sendExpoNotification(user.expoPushToken, title, message, data);

    // Fallback to OneSignal if Expo fails and fallback is configured
    if (!result.success && route.fallback === 'onesignal' && user.oneSignalEnabled) {
      console.log('[NotificationRouter] Expo failed, falling back to OneSignal');
      result = await oneSignalService.sendNotificationToUser(userId, title, message, data);
      return { ...result, service: 'onesignal_fallback' };
    }

    return { ...result, service: 'expo' };
  }

  // Route to OneSignal if configured for this notification type
  if (route.service === 'onesignal') {
    result = await oneSignalService.sendNotificationToUser(userId, title, message, data);
    return { ...result, service: 'onesignal' };
  }

  // Handle case where Expo is configured but user has no token
  if (route.service === 'expo' && !user.expoPushToken) {
    // Try fallback if available
    if (route.fallback === 'onesignal' && user.oneSignalEnabled) {
      console.log('[NotificationRouter] No Expo token, using OneSignal fallback');
      result = await oneSignalService.sendNotificationToUser(userId, title, message, data);
      return { ...result, service: 'onesignal_fallback' };
    }

    return { success: false, service: 'no_token', error: 'No notification token available' };
  }

  return { success: false, service: 'no_route', error: 'No valid notification route found' };
}

/**
 * Get routing configuration for a notification type
 * Useful for debugging and monitoring
 */
export function getNotificationRoute(type: NotificationType): NotificationRoute {
  return NOTIFICATION_ROUTES[type];
}

/**
 * Check if notification type has fallback enabled
 */
export function hasFallback(type: NotificationType): boolean {
  return NOTIFICATION_ROUTES[type].fallback !== null;
}

/**
 * Get primary service for a notification type
 */
export function getPrimaryService(type: NotificationType): 'expo' | 'onesignal' {
  return NOTIFICATION_ROUTES[type].service;
}
