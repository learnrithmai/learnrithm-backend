/**
 * deviceService — multi-device push-token management + server-side preferences.
 *
 * Source of truth for the `Device` table (one row per (userId, pushToken)),
 * with a backward-compat mirror of the most-recent token into the legacy
 * `User.expoPushToken` / `expoPlatform` / `expoTokenUpdatedAt` cache fields.
 *
 * Design notes:
 *  - The Device table is the authoritative multi-device registry; the User
 *    mirror exists only so legacy single-token code paths keep working until
 *    every reader migrates to getActiveDevices().
 *  - `upsertDevice` enforces the per-user device cap (NOTIFICATION_CONFIG.
 *    maxDevicesPerUser) by dropping the oldest by lastSeenAt — fire-and-forget
 *    so a cap-enforcement failure can never block registration.
 *  - `getNotificationPreference` upserts a default row (all category flags
 *    true, caps from config, quiet hours off) so callers never have to merge
 *    defaults themselves.
 *  - Cache-clearing helpers swallow their own errors: a token mirror write
 *    failing must not crash the device write that already succeeded.
 */
import type { Device, NotificationPreference } from '@prisma/client';

import prisma from '@/config/db/prisma';
import { NOTIFICATION_CONFIG } from '@/notifications/constants';

// ─── upsertDevice ────────────────────────────────────────────────────────────

export interface UpsertDeviceInput {
  userId: string;
  pushToken: string;
  platform: string;
  deviceId?: string;
  appVersion?: string;
  bundleId?: string;
  timezone?: string;
}

/**
 * Upsert a (userId, pushToken) Device row. On match, refresh platform /
 * deviceId / appVersion / bundleId / lastSeenAt and re-activate (isActive=true,
 * invalidAt=null). On create, enforce the per-user device cap afterwards.
 *
 * Also mirrors the token into the legacy User cache fields so single-token
 * callers keep working, sets User.notificationsEnabled=true ONLY when nullish
 * (a user who explicitly disabled notifications must not be silently
 * re-enabled by a re-register), and updates User.timezone when provided.
 */
export async function upsertDevice(
  input: UpsertDeviceInput
): Promise<{ device: Device; created: boolean }> {
  const now = new Date();
  const { userId, pushToken, platform, deviceId, appVersion, bundleId, timezone } = input;

  const existing = await prisma.device.findUnique({
    where: { userId_pushToken: { userId, pushToken } },
  });

  let device: Device;
  let created = false;

  if (existing) {
    device = await prisma.device.update({
      where: { id: existing.id },
      data: {
        platform,
        ...(deviceId !== undefined ? { deviceId } : {}),
        ...(appVersion !== undefined ? { appVersion } : {}),
        ...(bundleId !== undefined ? { bundleId } : {}),
        lastSeenAt: now,
        isActive: true,
        invalidAt: null,
        invalidReason: null,
      },
    });
  } else {
    device = await prisma.device.create({
      data: {
        userId,
        pushToken,
        platform,
        lastSeenAt: now,
        ...(deviceId !== undefined ? { deviceId } : {}),
        ...(appVersion !== undefined ? { appVersion } : {}),
        ...(bundleId !== undefined ? { bundleId } : {}),
      },
    });
    created = true;

    // Cap enforcement is a post-create optimization: errors are swallowed so a
    // failure here never blocks a successful registration (the next register
    // will retry). Only the create path can exceed the cap (updates don't
    // change the count). Awaited (not fire-and-forget) so it stays deterministic
    // and testable — it's a bounded count + bounded deleteMany.
    try {
      await enforceDeviceCap(userId);
    } catch (err) {
      console.warn('[deviceService.upsertDevice] cap enforcement failed (non-blocking)', err);
    }
  }

  // Mirror into the legacy User cache. Read first so we only flip
  // notificationsEnabled when it's genuinely nullish — never override an
  // explicit false (the user opted out).
  const userBefore = await prisma.user
    .findUnique({ where: { id: userId }, select: { notificationsEnabled: true } })
    .catch((err) => {
      console.warn('[deviceService.upsertDevice] User lookup failed', err);
      return null;
    });

  await prisma.user.update({
    where: { id: userId },
    data: {
      expoPushToken: pushToken,
      expoPlatform: platform,
      expoTokenUpdatedAt: now,
      ...(userBefore && userBefore.notificationsEnabled == null
        ? { notificationsEnabled: true }
        : {}),
      ...(timezone ? { timezone } : {}),
    },
  });

  return { device, created };
}

// ─── deregisterDevice ────────────────────────────────────────────────────────

/**
 * Delete the Device row for (userId, pushToken) — used on logout / account
 * switch. If the deleted token was the one cached on User.expoPushToken, clear
 * that cache too (so a stale token isn't pushed to after logout).
 */
export async function deregisterDevice(
  userId: string,
  pushToken: string
): Promise<{ deleted: boolean }> {
  const device = await prisma.device.findUnique({
    where: { userId_pushToken: { userId, pushToken } },
  });

  if (!device) {
    // Even if the Device row is already gone, clear the cache if it still
    // references this token (e.g. Device row expired but User cache lingered).
    await maybeClearUserTokenCache(userId, pushToken);
    return { deleted: false };
  }

  await prisma.device.delete({ where: { id: device.id } });
  await maybeClearUserTokenCache(userId, pushToken);
  return { deleted: true };
}

// ─── getActiveDevices ────────────────────────────────────────────────────────

/** All active devices for a user, most-recent lastSeenAt first. */
export async function getActiveDevices(userId: string): Promise<Device[]> {
  return prisma.device.findMany({
    where: { userId, isActive: true },
    orderBy: { lastSeenAt: 'desc' },
  });
}

// ─── markDeviceInvalid ───────────────────────────────────────────────────────

/**
 * Mark a device inactive (Expo reported DeviceNotRegistered etc.). Clears the
 * User.expoPushToken cache if this device's token was the cached one. No-op if
 * the device doesn't exist.
 */
export async function markDeviceInvalid(deviceId: string, reason: string): Promise<void> {
  const device = await prisma.device.findUnique({ where: { id: deviceId } });
  if (!device) return;

  await prisma.device.update({
    where: { id: deviceId },
    data: {
      isActive: false,
      invalidAt: new Date(),
      invalidReason: reason,
    },
  });

  await maybeClearUserTokenCache(device.userId, device.pushToken);
}

// ─── getNotificationPreference ───────────────────────────────────────────────

/**
 * Read a user's NotificationPreference row, upserting a default if missing.
 * Defaults: all category flags true, caps from NOTIFICATION_CONFIG, quiet
 * hours off. The upsert is race-safe (two parallel first-time readers both
 * get the same row).
 */
export async function getNotificationPreference(
  userId: string
): Promise<NotificationPreference> {
  return prisma.notificationPreference.upsert({
    where: { userId },
    create: defaultPreferenceCreate(userId),
    update: {},
  });
}

// ─── updateNotificationPreference ────────────────────────────────────────────

/** Whitelisted preference flags accepted by PATCH /preferences. */
const PREFERENCE_ALLOWED_KEYS = new Set<keyof NotificationPreference>([
  'enabled',
  'learningReminders',
  'courseReminders',
  'quizReminders',
  'streakReminders',
  'milestones',
  'reengagement',
  'quietHoursEnabled',
  'quietHoursStart',
  'quietHoursEnd',
  'preferredLocalHour',
  'maxPerDay',
  'minHoursBetweenNotifications',
  'timezone',
]);

/**
 * Patch a user's NotificationPreference. Only whitelisted fields are applied
 * (so a malicious body can't overwrite userId / id / timestamps). Row is
 * upserted so a never-set user gets defaults merged with the patch.
 */
export async function updateNotificationPreference(
  userId: string,
  patch: Record<string, unknown>
): Promise<NotificationPreference> {
  const safePatch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (PREFERENCE_ALLOWED_KEYS.has(key as keyof NotificationPreference)) {
      safePatch[key] = value;
    }
  }

  return prisma.notificationPreference.upsert({
    where: { userId },
    create: { ...defaultPreferenceCreate(userId), ...safePatch },
    update: safePatch,
  });
}

// ─── helpers ─────────────────────────────────────────────────────────────────

/** Default create payload shared by get + update (single source of defaults). */
function defaultPreferenceCreate(userId: string) {
  return {
    userId,
    enabled: true,
    learningReminders: true,
    courseReminders: true,
    quizReminders: true,
    streakReminders: true,
    milestones: true,
    reengagement: true,
    quietHoursEnabled: false,
    maxPerDay: NOTIFICATION_CONFIG.defaultMaxPerDay,
    minHoursBetweenNotifications: NOTIFICATION_CONFIG.defaultMinHoursBetween,
  };
}

/**
 * If the user's cached expoPushToken matches `pushToken`, clear the cache
 * (pushToken + platform + token-updated-at). Swallows its own errors so a
 * cache-clear failure never crashes the caller's primary operation.
 */
async function maybeClearUserTokenCache(userId: string, pushToken: string): Promise<void> {
  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { expoPushToken: true },
    });
    if (user?.expoPushToken === pushToken) {
      await prisma.user.update({
        where: { id: userId },
        data: {
          expoPushToken: null,
          expoPlatform: null,
          expoTokenUpdatedAt: new Date(),
        },
      });
    }
  } catch (err) {
    console.warn('[deviceService.maybeClearUserTokenCache] failed', err);
  }
}

/**
 * Enforce the per-user device cap by deleting the oldest-by-lastSeenAt rows
 * beyond NOTIFICATION_CONFIG.maxDevicesPerUser. Tie-break by createdAt asc so
 * the older of two equally-stale devices is dropped first. The just-upserted
 * device is safe — it has the most recent lastSeenAt (now).
 */
async function enforceDeviceCap(userId: string): Promise<void> {
  const cap = NOTIFICATION_CONFIG.maxDevicesPerUser;
  const count = await prisma.device.count({ where: { userId } });
  if (count <= cap) return;

  const excess = count - cap;
  const toDrop = await prisma.device.findMany({
    where: { userId },
    orderBy: [{ lastSeenAt: 'asc' }, { createdAt: 'asc' }],
    take: excess,
    select: { id: true },
  });
  if (toDrop.length === 0) return;

  await prisma.device.deleteMany({
    where: { id: { in: toDrop.map((d) => d.id) } },
  });
}
