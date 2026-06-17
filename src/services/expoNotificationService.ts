import axios from 'axios';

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
): Promise<{success: boolean; error?: string; code?: string; receiptId?: string; retryable?: boolean}> {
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
): Promise<{success: boolean; sent: number; failed: number}> {
  const prisma = (await import('@config/db/prisma')).default;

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
