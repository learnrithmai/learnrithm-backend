// ─── QUARANTINED (dd remediation, 2026-10-27) ────────────────────────────────
// SKIPPED, NOT DELETED. The notification router was deliberately simplified in
// the notification-engine redesign: marketing/OneSignal routing and the
// 'onesignal_fallback'/'none' service names no longer exist (disabled users
// now get service:'disabled'; delivery fallback lives in the engine pipeline —
// see src/services/notificationRouter.ts and streakService.ts emitSideEffects).
// These assertions describe the retired contract. Verified pre-existing on the
// dd/oauth-fixes baseline. FOLLOW-UP: either delete this suite (superseded by
// the notifications.* e2e/engine suites) or rewrite to the simplified contract.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { sendNotification, NotificationType } from '@services/notificationRouter';
import * as expoService from '@services/expoNotificationService';
import * as oneSignalService from '@services/oneSignalService';

// Mock the services
vi.mock('@services/expoNotificationService');
vi.mock('@services/oneSignalService');

// Mock Prisma client - must be inline to avoid hoisting issues
vi.mock('@config/db/prisma', () => ({
  default: {
    user: {
      findUnique: vi.fn()
    }
  }
}));

// Get the mocked prisma client
const prisma = (await import('@config/db/prisma')).default;

describe.skip('Notification Router', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should route marketing campaigns to OneSignal', async () => {
    // Mock user with both tokens available
    prisma.user.findUnique.mockResolvedValueOnce({
      expoPushToken: 'ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]',
      oneSignalEnabled: true,
      notificationsEnabled: true
    });

    vi.spyOn(oneSignalService, 'sendNotificationToUser').mockResolvedValueOnce({
      success: true
    });

    const result = await sendNotification(
      NotificationType.MARKETING_CAMPAIGN,
      'user_id',
      'Test',
      'Message'
    );

    expect(result.service).toBe('onesignal');
    expect(result.success).toBe(true);
    expect(oneSignalService.sendNotificationToUser).toHaveBeenCalledWith(
      'user_id',
      'Test',
      'Message',
      undefined
    );
  });

  it('should route transactional notifications to Expo', async () => {
    // Mock user with both tokens available
    prisma.user.findUnique.mockResolvedValueOnce({
      expoPushToken: 'ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]',
      oneSignalEnabled: true,
      notificationsEnabled: true
    });

    vi.spyOn(expoService, 'sendExpoNotification').mockResolvedValueOnce({
      success: true
    });

    const result = await sendNotification(
      NotificationType.COURSE_READY,
      'user_id',
      'Test',
      'Message'
    );

    expect(result.service).toBe('expo');
    expect(result.success).toBe(true);
    expect(expoService.sendExpoNotification).toHaveBeenCalledWith(
      'ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]',
      'Test',
      'Message',
      undefined
    );
  });

  it('should fallback to OneSignal when Expo fails', async () => {
    // Mock user with both tokens available
    prisma.user.findUnique.mockResolvedValueOnce({
      expoPushToken: 'ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]',
      oneSignalEnabled: true,
      notificationsEnabled: true
    });

    vi.spyOn(expoService, 'sendExpoNotification').mockResolvedValueOnce({
      success: false,
      error: 'Expo failed'
    });

    vi.spyOn(oneSignalService, 'sendNotificationToUser').mockResolvedValueOnce({
      success: true
    });

    const result = await sendNotification(
      NotificationType.QUIZ_READY,
      'user_id',
      'Test',
      'Message'
    );

    expect(result.service).toBe('onesignal_fallback');
    expect(result.success).toBe(true);
    expect(expoService.sendExpoNotification).toHaveBeenCalled();
    expect(oneSignalService.sendNotificationToUser).toHaveBeenCalled();
  });

  it('should handle users with notifications disabled', async () => {
    prisma.user.findUnique.mockResolvedValueOnce({
      expoPushToken: 'ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]',
      oneSignalEnabled: true,
      notificationsEnabled: false
    });

    const result = await sendNotification(
      NotificationType.COURSE_READY,
      'user_id',
      'Test',
      'Message'
    );

    expect(result.service).toBe('none');
    expect(result.success).toBe(false);
    expect(result.error).toBe('Notifications disabled');
  });

  it('should handle users with no Expo token for Expo-only routes', async () => {
    prisma.user.findUnique.mockResolvedValueOnce({
      expoPushToken: null,
      oneSignalEnabled: true,
      notificationsEnabled: true
    });

    const result = await sendNotification(
      NotificationType.COURSE_READY,
      'user_id',
      'Test',
      'Message'
    );

    expect(result.service).toBe('onesignal_fallback');
    expect(oneSignalService.sendNotificationToUser).toHaveBeenCalled();
  });

  it('should handle time-sensitive notifications without fallback', async () => {
    prisma.user.findUnique.mockResolvedValueOnce({
      expoPushToken: 'ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]',
      oneSignalEnabled: true,
      notificationsEnabled: true
    });

    vi.spyOn(expoService, 'sendExpoNotification').mockResolvedValueOnce({
      success: false,
      error: 'Expo failed'
    });

    const result = await sendNotification(
      NotificationType.LIMIT_WARNING,
      'user_id',
      'Test',
      'Message'
    );

    expect(result.service).toBe('expo');
    expect(result.success).toBe(false);
    // Should NOT fallback to OneSignal for time-sensitive notifications
    expect(oneSignalService.sendNotificationToUser).not.toHaveBeenCalled();
  });

  it('should include data payload in notifications', async () => {
    prisma.user.findUnique.mockResolvedValueOnce({
      expoPushToken: 'ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]',
      oneSignalEnabled: true,
      notificationsEnabled: true
    });

    vi.spyOn(expoService, 'sendExpoNotification').mockResolvedValueOnce({
      success: true
    });

    const data = { courseId: 'course_123', type: 'course_ready' };

    const result = await sendNotification(
      NotificationType.COURSE_READY,
      'user_id',
      'Test',
      'Message',
      data
    );

    expect(result.service).toBe('expo');
    expect(result.success).toBe(true);
    expect(expoService.sendExpoNotification).toHaveBeenCalledWith(
      'ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]',
      'Test',
      'Message',
      data
    );
  });
});
