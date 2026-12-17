/**
 * backend/src/routes/api/v2/expoNotifications.ts
 *
 * Multi-device push-token management + delivery-tracking endpoints + server-
 * side preferences. Mounted at /notifications behind frontendSessionAuth by
 * the v2 coordinator — every route is self-scoped to req.user.id.
 *
 * Replaces the legacy single-token flow (which wrote User.expoPushToken
 * directly + mirrored to OneSignal). The new source of truth is the Device
 * table via deviceService; the User cache is mirrored for backward compat.
 */
import { Router, Request, Response } from 'express';
import { asyncWrapper } from '@/middleware/asyncWrapper';
import prisma from '@/config/db/prisma';
import { recordEvent } from '@/services/activityService';
import {
  upsertDevice,
  deregisterDevice,
  getActiveDevices,
  getNotificationPreference,
  updateNotificationPreference,
} from '@/services/deviceService';
import { ActivityEventType } from '@/notifications/constants';
import { normalizeTimezone } from '@/utils/timezone';

/**
 * Persist the learner's IANA timezone on User.timezone (what the streak sweep
 * and engine read) and mirror it to NotificationPreference.timezone when that
 * row exists. Best-effort: never throws, never fails the registration.
 */
export async function saveUserTimezone(userId: string, tz: string): Promise<void> {
  try {
    await prisma.user.update({ where: { id: userId }, data: { timezone: tz } });
  } catch (err) {
    console.warn('[expo-token] timezone update failed', err);
  }
  try {
    await prisma.notificationPreference.updateMany({
      where: { userId },
      data: { timezone: tz },
    });
  } catch {
    /* mirror only */
  }
}

const router = Router();

// ExponentPushToken[<20+ alphanumeric>] — validate before hitting the DB.
const EXPO_TOKEN_RE = /^ExponentPushToken\[([A-Za-z0-9]{20,})\]$/;

/** Local-hour fields that must be an integer in [0, 23] when provided. */
const LOCAL_HOUR_FIELDS = ['quietHoursStart', 'quietHoursEnd', 'preferredLocalHour'] as const;

// ─── POST /expo-token ────────────────────────────────────────────────────────

/**
 * Register / refresh an Expo push token. Idempotent: re-registering the same
 * token on the same user just refreshes lastSeenAt + re-activates. Multi-device
 * aware — a user may have up to NOTIFICATION_CONFIG.maxDevicesPerUser devices.
 */
router.post(
  '/expo-token',
  asyncWrapper(async (req: Request, res: Response) => {
    const user = req.user as { id: string };
    const {
      expoToken,
      platform,
      timezone,
      deviceId,
      appVersion,
      bundleId,
    } = req.body ?? {};

    if (typeof expoToken !== 'string' || !EXPO_TOKEN_RE.test(expoToken)) {
      return res.status(400).json({ error: 'Invalid expoToken' });
    }
    if (typeof platform !== 'string' || platform.trim() === '') {
      return res.status(400).json({ error: 'platform is required' });
    }

    const { device } = await upsertDevice({
      userId: user.id,
      pushToken: expoToken,
      platform,
      ...(deviceId !== undefined ? { deviceId } : {}),
      ...(appVersion !== undefined ? { appVersion } : {}),
      ...(bundleId !== undefined ? { bundleId } : {}),
    });

    // Persist the client's IANA timezone on the User. The notification
    // engine's streak/daily logic keys on User.timezone — before this, the
    // phone's timezone was sent on every registration and silently dropped
    // (the Device model has no timezone field), so most users fell back to
    // UTC and "today" in their notifications was wrong. Writing it here (on
    // every registration, not just when null) also keeps it accurate when
    // the learner travels. Best-effort: never fails the registration.
    // Only a zone Intl accepts is stored — an invalid one would throw inside
    // the local-hour math. Invalid values are ignored (registration still
    // succeeds) and reported back as timezoneSaved:false.
    const tz = normalizeTimezone(timezone);
    if (tz) {
      await saveUserTimezone(user.id, tz);
    }

    return res.status(200).json({
      success: true,
      deviceId: device.id,
      multiDevice: true,
      timezoneSaved: Boolean(tz),
    });
  })
);

// ─── DELETE /expo-token ──────────────────────────────────────────────────────

/** Deregister a token (logout / account switch). Idempotent. */
router.delete(
  '/expo-token',
  asyncWrapper(async (req: Request, res: Response) => {
    const user = req.user as { id: string };
    const { expoToken } = req.body ?? {};

    if (typeof expoToken !== 'string' || expoToken.trim() === '') {
      return res.status(400).json({ error: 'expoToken is required' });
    }

    await deregisterDevice(user.id, expoToken);
    return res.status(200).json({ success: true });
  })
);

// ─── GET /status ─────────────────────────────────────────────────────────────

/** Active-device count + preference enabled summary. */
router.get(
  '/status',
  asyncWrapper(async (req: Request, res: Response) => {
    const user = req.user as { id: string };

    const [devices, prefs] = await Promise.all([
      getActiveDevices(user.id),
      getNotificationPreference(user.id),
    ]);

    return res.status(200).json({
      success: true,
      activeDevices: devices.length,
      devices: devices.map((d) => ({
        id: d.id,
        platform: d.platform,
        appVersion: d.appVersion,
        lastSeenAt: d.lastSeenAt,
      })),
      preferences: {
        enabled: prefs.enabled,
        learningReminders: prefs.learningReminders,
        courseReminders: prefs.courseReminders,
        quizReminders: prefs.quizReminders,
        streakReminders: prefs.streakReminders,
        milestones: prefs.milestones,
        reengagement: prefs.reengagement,
        quietHoursEnabled: prefs.quietHoursEnabled,
      },
    });
  })
);

// ─── PATCH /preferences ──────────────────────────────────────────────────────

/**
 * Update any subset of NotificationPreference fields. Only whitelisted keys
 * reach the service (see updateNotificationPreference); local-hour fields are
 * validated to be integers in [0, 23].
 */
router.patch(
  '/preferences',
  asyncWrapper(async (req: Request, res: Response) => {
    const user = req.user as { id: string };
    const body = (req.body ?? {}) as Record<string, unknown>;

    for (const field of LOCAL_HOUR_FIELDS) {
      if (field in body && body[field] != null) {
        const n = Number(body[field]);
        if (!Number.isInteger(n) || n < 0 || n > 23) {
          return res.status(400).json({ error: `${field} must be an integer 0-23` });
        }
        body[field] = n;
      }
    }

    const preferences = await updateNotificationPreference(user.id, body);
    return res.status(200).json({ success: true, preferences });
  })
);

// ─── POST /open ──────────────────────────────────────────────────────────────

/**
 * Mark a notification opened. Idempotent: a notification already opened or
 * converted is not downgraded. Records a NOTIFICATION_OPENED activity event
 * fire-and-forget so a logging failure never blocks the status update.
 */
router.post(
  '/open',
  asyncWrapper(async (req: Request, res: Response) => {
    const user = req.user as { id: string };
    const { notificationId } = req.body ?? {};

    if (typeof notificationId !== 'string' || notificationId.trim() === '') {
      return res.status(400).json({ error: 'notificationId is required' });
    }

    const log = await prisma.notificationLog.findFirst({
      where: { id: notificationId, userId: user.id },
    });
    if (!log) {
      return res.status(404).json({ error: 'Notification not found' });
    }

    // Don't downgrade a converted notification, and skip the write if already opened.
    if (log.status !== 'opened' && log.status !== 'converted') {
      await prisma.notificationLog.update({
        where: { id: notificationId },
        data: { status: 'opened', openedAt: new Date() },
      });
    }

    recordEvent({
      userId: user.id,
      eventType: ActivityEventType.NOTIFICATION_OPENED,
      entityId: notificationId,
      entityType: 'notification',
    }).catch((err) => console.warn('[notifications/open] recordEvent failed', err));

    return res.status(200).json({ success: true, status: 'opened' });
  })
);

// ─── POST /dismiss ───────────────────────────────────────────────────────────

/**
 * Mark a notification dismissed. Records a NOTIFICATION_OPENED event (the
 * closest available signal — there is no NOTIFICATION_DISMISSED type) with
 * metadata.action='dismissed' so the distinction is preserved downstream.
 */
router.post(
  '/dismiss',
  asyncWrapper(async (req: Request, res: Response) => {
    const user = req.user as { id: string };
    const { notificationId } = req.body ?? {};

    if (typeof notificationId !== 'string' || notificationId.trim() === '') {
      return res.status(400).json({ error: 'notificationId is required' });
    }

    const log = await prisma.notificationLog.findFirst({
      where: { id: notificationId, userId: user.id },
    });
    if (!log) {
      return res.status(404).json({ error: 'Notification not found' });
    }

    // Don't downgrade a converted notification.
    if (log.status !== 'converted' && log.status !== 'dismissed') {
      await prisma.notificationLog.update({
        where: { id: notificationId },
        data: { status: 'dismissed', dismissedAt: new Date() },
      });
    }

    recordEvent({
      userId: user.id,
      eventType: ActivityEventType.NOTIFICATION_OPENED,
      entityId: notificationId,
      entityType: 'notification',
      metadata: { action: 'dismissed' },
    }).catch((err) => console.warn('[notifications/dismiss] recordEvent failed', err));

    return res.status(200).json({ success: true, status: 'dismissed' });
  })
);

// ─── POST /convert ───────────────────────────────────────────────────────────

/**
 * Mark a notification converted (the user took the goal action). Idempotent —
 * a notification already converted is left untouched. Records a
 * NOTIFICATION_CONVERTED activity event fire-and-forget.
 */
router.post(
  '/convert',
  asyncWrapper(async (req: Request, res: Response) => {
    const user = req.user as { id: string };
    const { notificationId } = req.body ?? {};

    if (typeof notificationId !== 'string' || notificationId.trim() === '') {
      return res.status(400).json({ error: 'notificationId is required' });
    }

    const log = await prisma.notificationLog.findFirst({
      where: { id: notificationId, userId: user.id },
    });
    if (!log) {
      return res.status(404).json({ error: 'Notification not found' });
    }

    if (log.status !== 'converted') {
      await prisma.notificationLog.update({
        where: { id: notificationId },
        data: { status: 'converted', convertedAt: new Date() },
      });
    }

    recordEvent({
      userId: user.id,
      eventType: ActivityEventType.NOTIFICATION_CONVERTED,
      entityId: notificationId,
      entityType: 'notification',
    }).catch((err) => console.warn('[notifications/convert] recordEvent failed', err));

    return res.status(200).json({ success: true, status: 'converted' });
  })
);

export default router;
