/**
 * deviceService tests.
 *
 * Mocks prisma (default export) and asserts the contract:
 *  - upsertDevice: create vs update vs cap enforcement + User-cache mirror.
 *  - deregisterDevice: deletes + clears User cache only when token matches.
 *  - getActiveDevices: isActive filter + most-recent-first ordering.
 *  - markDeviceInvalid: flips flags + clears User cache when token matches.
 *  - getNotificationPreference: upserts sane defaults when missing.
 *  - updateNotificationPreference: whitelists fields, drops attempts to
 *    overwrite protected columns (userId / id / timestamps).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/config/db/prisma', () => {
  const mock = {
    device: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      deleteMany: vi.fn(),
      count: vi.fn(),
    },
    notificationPreference: {
      findUnique: vi.fn(),
      upsert: vi.fn(),
      update: vi.fn(),
      create: vi.fn(),
    },
    user: {
      findUnique: vi.fn(),
      update: vi.fn(),
    },
  };
  return { default: mock };
});

import prisma from '@/config/db/prisma';
import {
  upsertDevice,
  deregisterDevice,
  getActiveDevices,
  markDeviceInvalid,
  getNotificationPreference,
  updateNotificationPreference,
} from '@/services/deviceService';
import { NOTIFICATION_CONFIG } from '@/notifications/constants';

const mp = prisma as unknown as {
  device: {
    findUnique: ReturnType<typeof vi.fn>;
    findMany: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
    deleteMany: ReturnType<typeof vi.fn>;
    count: ReturnType<typeof vi.fn>;
  };
  notificationPreference: {
    findUnique: ReturnType<typeof vi.fn>;
    upsert: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
  };
  user: {
    findUnique: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
  };
};

beforeEach(() => {
  vi.clearAllMocks();
});

// ─── upsertDevice ────────────────────────────────────────────────────────────

describe('upsertDevice', () => {
  it('creates a new device when none exists and mirrors token into the User cache', async () => {
    mp.device.findUnique.mockResolvedValue(null);
    mp.device.create.mockResolvedValue({
      id: 'd1',
      userId: 'u1',
      pushToken: 'tok',
      platform: 'ios',
    });
    mp.device.count.mockResolvedValue(1); // under cap
    mp.user.findUnique.mockResolvedValue({ notificationsEnabled: null });
    mp.user.update.mockResolvedValue({});

    const result = await upsertDevice({
      userId: 'u1',
      pushToken: 'tok',
      platform: 'ios',
      timezone: 'America/New_York',
    });

    expect(result.created).toBe(true);
    expect(result.device.id).toBe('d1');
    expect(mp.device.create).toHaveBeenCalledTimes(1);

    const createArg = mp.device.create.mock.calls[0][0];
    expect(createArg.data).toMatchObject({
      userId: 'u1',
      pushToken: 'tok',
      platform: 'ios',
    });
    expect(createArg.data.lastSeenAt).toBeInstanceOf(Date);

    // Mirrored into User cache, including notificationsEnabled (was nullish).
    expect(mp.user.update).toHaveBeenCalledTimes(1);
    const userArg = mp.user.update.mock.calls[0][0];
    expect(userArg.where).toEqual({ id: 'u1' });
    expect(userArg.data).toMatchObject({
      expoPushToken: 'tok',
      expoPlatform: 'ios',
      notificationsEnabled: true,
      timezone: 'America/New_York',
    });
    expect(userArg.data.expoTokenUpdatedAt).toBeInstanceOf(Date);
  });

  it('updates platform/lastSeen/isActive/appVersion when the device already exists', async () => {
    const existing = {
      id: 'd1',
      userId: 'u1',
      pushToken: 'tok',
      platform: 'android',
    };
    mp.device.findUnique.mockResolvedValue(existing);
    mp.device.update.mockResolvedValue({ ...existing, platform: 'ios', isActive: true });
    mp.user.findUnique.mockResolvedValue({ notificationsEnabled: true });
    mp.user.update.mockResolvedValue({});

    const result = await upsertDevice({
      userId: 'u1',
      pushToken: 'tok',
      platform: 'ios',
      appVersion: '1.2.3',
    });

    expect(result.created).toBe(false);
    expect(mp.device.create).not.toHaveBeenCalled();
    expect(mp.device.update).toHaveBeenCalledTimes(1);

    const updateArg = mp.device.update.mock.calls[0][0];
    expect(updateArg.where).toEqual({ id: 'd1' });
    expect(updateArg.data).toMatchObject({
      platform: 'ios',
      appVersion: '1.2.3',
      isActive: true,
      invalidAt: null,
      invalidReason: null,
    });
    expect(updateArg.data.lastSeenAt).toBeInstanceOf(Date);
  });

  it('does NOT re-enable notifications when the user already has an explicit value', async () => {
    mp.device.findUnique.mockResolvedValue(null);
    mp.device.create.mockResolvedValue({ id: 'd1' });
    mp.device.count.mockResolvedValue(1);
    mp.user.findUnique.mockResolvedValue({ notificationsEnabled: false }); // explicit opt-out
    mp.user.update.mockResolvedValue({});

    await upsertDevice({
      userId: 'u1',
      pushToken: 'tok',
      platform: 'ios',
    });

    const userArg = mp.user.update.mock.calls[0][0];
    expect(userArg.data).not.toHaveProperty('notificationsEnabled');
  });

  it('enforces the maxDevicesPerUser cap on create by dropping oldest by lastSeenAt', async () => {
    mp.device.findUnique.mockResolvedValue(null); // new device → create path
    mp.device.create.mockResolvedValue({ id: 'd6' });
    mp.device.count.mockResolvedValue(NOTIFICATION_CONFIG.maxDevicesPerUser + 1); // over cap
    mp.device.findMany.mockResolvedValue([{ id: 'oldest' }]);
    mp.device.deleteMany.mockResolvedValue({ count: 1 });
    mp.user.findUnique.mockResolvedValue({ notificationsEnabled: true });
    mp.user.update.mockResolvedValue({});

    await upsertDevice({
      userId: 'u1',
      pushToken: 'tok6',
      platform: 'ios',
    });

    expect(mp.device.count).toHaveBeenCalledWith({ where: { userId: 'u1' } });
    // Oldest-first ordering requested, take = excess count.
    expect(mp.device.findMany.mock.calls[0][0]).toMatchObject({
      where: { userId: 'u1' },
      orderBy: [{ lastSeenAt: 'asc' }, { createdAt: 'asc' }],
      take: 1,
    });
    expect(mp.device.deleteMany).toHaveBeenCalledTimes(1);
    expect(mp.device.deleteMany.mock.calls[0][0].where.id.in).toEqual(['oldest']);
  });

  it('skips cap enforcement entirely on the update path', async () => {
    mp.device.findUnique.mockResolvedValue({ id: 'd1' });
    mp.device.update.mockResolvedValue({ id: 'd1' });
    mp.user.findUnique.mockResolvedValue({ notificationsEnabled: true });
    mp.user.update.mockResolvedValue({});

    await upsertDevice({ userId: 'u1', pushToken: 'tok', platform: 'ios' });

    expect(mp.device.count).not.toHaveBeenCalled();
    expect(mp.device.deleteMany).not.toHaveBeenCalled();
  });
});

// ─── deregisterDevice ────────────────────────────────────────────────────────

describe('deregisterDevice', () => {
  it('deletes the row and clears the User cache when the token matched', async () => {
    mp.device.findUnique.mockResolvedValue({ id: 'd1', userId: 'u1', pushToken: 'tok' });
    mp.device.delete.mockResolvedValue({});
    mp.user.findUnique.mockResolvedValue({ expoPushToken: 'tok' });
    mp.user.update.mockResolvedValue({});

    const result = await deregisterDevice('u1', 'tok');
    expect(result).toEqual({ deleted: true });
    expect(mp.device.delete).toHaveBeenCalledWith({ where: { id: 'd1' } });
    expect(mp.user.update).toHaveBeenCalledTimes(1);
    const arg = mp.user.update.mock.calls[0][0];
    expect(arg.data.expoPushToken).toBeNull();
    expect(arg.data.expoPlatform).toBeNull();
  });

  it('returns deleted:false without throwing when the device is not found', async () => {
    mp.device.findUnique.mockResolvedValue(null);
    mp.user.findUnique.mockResolvedValue({ expoPushToken: 'other' });

    const result = await deregisterDevice('u1', 'tok');
    expect(result).toEqual({ deleted: false });
    expect(mp.device.delete).not.toHaveBeenCalled();
  });

  it('does NOT clear the User cache when the deregistered token does not match', async () => {
    mp.device.findUnique.mockResolvedValue({ id: 'd1', userId: 'u1', pushToken: 'tok' });
    mp.device.delete.mockResolvedValue({});
    mp.user.findUnique.mockResolvedValue({ expoPushToken: 'different' });

    await deregisterDevice('u1', 'tok');
    expect(mp.user.update).not.toHaveBeenCalled();
  });
});

// ─── getActiveDevices ────────────────────────────────────────────────────────

describe('getActiveDevices', () => {
  it('returns active devices ordered by most-recent lastSeenAt', async () => {
    const devices = [
      { id: 'd2', lastSeenAt: new Date('2026-01-02') },
      { id: 'd1', lastSeenAt: new Date('2026-01-01') },
    ];
    mp.device.findMany.mockResolvedValue(devices);

    const result = await getActiveDevices('u1');
    expect(result).toEqual(devices);
    expect(mp.device.findMany.mock.calls[0][0]).toMatchObject({
      where: { userId: 'u1', isActive: true },
      orderBy: { lastSeenAt: 'desc' },
    });
  });
});

// ─── markDeviceInvalid ───────────────────────────────────────────────────────

describe('markDeviceInvalid', () => {
  it('flips isActive, sets invalidAt/invalidReason, and clears User cache if token matches', async () => {
    mp.device.findUnique.mockResolvedValue({ id: 'd1', userId: 'u1', pushToken: 'tok' });
    mp.device.update.mockResolvedValue({});
    mp.user.findUnique.mockResolvedValue({ expoPushToken: 'tok' });
    mp.user.update.mockResolvedValue({});

    await markDeviceInvalid('d1', 'DeviceNotRegistered');

    expect(mp.device.update).toHaveBeenCalledTimes(1);
    const arg = mp.device.update.mock.calls[0][0];
    expect(arg.where).toEqual({ id: 'd1' });
    expect(arg.data).toMatchObject({
      isActive: false,
      invalidReason: 'DeviceNotRegistered',
    });
    expect(arg.data.invalidAt).toBeInstanceOf(Date);

    expect(mp.user.update).toHaveBeenCalledTimes(1);
    expect(mp.user.update.mock.calls[0][0].data.expoPushToken).toBeNull();
  });

  it('does NOT clear the User cache when the invalid token differs from the cached one', async () => {
    mp.device.findUnique.mockResolvedValue({ id: 'd1', userId: 'u1', pushToken: 'old-tok' });
    mp.device.update.mockResolvedValue({});
    mp.user.findUnique.mockResolvedValue({ expoPushToken: 'new-tok' });

    await markDeviceInvalid('d1', 'DeviceNotRegistered');
    expect(mp.user.update).not.toHaveBeenCalled();
  });

  it('is a no-op when the device does not exist', async () => {
    mp.device.findUnique.mockResolvedValue(null);

    await markDeviceInvalid('nope', 'X');

    expect(mp.device.update).not.toHaveBeenCalled();
    expect(mp.user.update).not.toHaveBeenCalled();
  });
});

// ─── getNotificationPreference ───────────────────────────────────────────────

describe('getNotificationPreference', () => {
  it('upserts with empty update so an existing row is returned unchanged', async () => {
    const existing = { id: 'p1', userId: 'u1', enabled: false };
    mp.notificationPreference.upsert.mockResolvedValue(existing);

    const result = await getNotificationPreference('u1');
    expect(result).toEqual(existing);

    const arg = mp.notificationPreference.upsert.mock.calls[0][0];
    expect(arg.where).toEqual({ userId: 'u1' });
    expect(arg.update).toEqual({});
  });

  it('creates defaults with all category flags true, caps from config, quiet hours off', async () => {
    mp.notificationPreference.upsert.mockResolvedValue({ id: 'p1', userId: 'u1' });

    await getNotificationPreference('u1');

    const arg = mp.notificationPreference.upsert.mock.calls[0][0];
    expect(arg.create).toMatchObject({
      userId: 'u1',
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
    });
  });
});

// ─── updateNotificationPreference ────────────────────────────────────────────

describe('updateNotificationPreference', () => {
  it('patches only allowed fields and drops attempts to overwrite protected columns', async () => {
    mp.notificationPreference.upsert.mockResolvedValue({ id: 'p1', userId: 'u1' });

    await updateNotificationPreference('u1', {
      enabled: false,
      preferredLocalHour: 9,
      timezone: 'UTC',
      // All of these MUST be dropped (whitelist enforcement):
      userId: 'attacker',
      id: 'attacker',
      createdAt: 'attacker',
      updatedAt: 'attacker',
    });

    const arg = mp.notificationPreference.upsert.mock.calls[0][0];
    expect(arg.update).toMatchObject({
      enabled: false,
      preferredLocalHour: 9,
      timezone: 'UTC',
    });
    expect(arg.update).not.toHaveProperty('userId');
    expect(arg.update).not.toHaveProperty('id');
    expect(arg.update).not.toHaveProperty('createdAt');
    expect(arg.update).not.toHaveProperty('updatedAt');
  });

  it('upserts (creates defaults merged with patch) when no row exists yet', async () => {
    mp.notificationPreference.upsert.mockResolvedValue({ id: 'p1', userId: 'u1' });

    await updateNotificationPreference('u1', { quietHoursEnabled: true });

    const arg = mp.notificationPreference.upsert.mock.calls[0][0];
    // Create payload keeps defaults but applies the patch on top.
    expect(arg.create.quietHoursEnabled).toBe(true);
    expect(arg.create.enabled).toBe(true);
    expect(arg.update).toEqual({ quietHoursEnabled: true });
  });
});
