import { Router } from 'express';
import { asyncWrapper } from '@/middleware/asyncWrapper';
import { Request, Response } from 'express';
import prisma from '@/config/db/prisma';
import { registerExpoTokenWithOneSignal } from '@/services/oneSignalService';

const router = Router();

/**
 * Register Expo token from client
 */
router.post(
  '/expo-token',
  asyncWrapper(async (req: Request, res: Response) => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ error: 'Unauthorized' });
      }

      const { expoToken, platform, timezone } = req.body;

      if (!expoToken || !platform) {
        return res.status(400).json({
          error: 'expoToken and platform are required'
        });
      }

      console.log('[Notifications] Registering Expo token:', { userId, platform });

      // Store in database. Also capture the client's IANA timezone so the
      // streak engine can resolve the user's local day (streak boundary).
      await prisma.user.update({
        where: { id: userId },
        data: {
          expoPushToken: expoToken,
          expoPlatform: platform,
          expoTokenUpdatedAt: new Date(),
          notificationsEnabled: true,
          ...(typeof timezone === 'string' && timezone
            ? { timezone }
            : {})
        }
      });

      // Register with OneSignal for marketing (fire-and-forget to avoid delay)
      registerExpoTokenWithOneSignal(userId, expoToken, platform).catch((error) => {
        console.warn('[Notifications] OneSignal registration failed (non-blocking):', error);
      });

      res.status(200).json({
        success: true,
        message: 'Token registered',
        oneSignalRegistered: true,
        tokenStored: true
      });
    } catch (error: any) {
      console.error('[Notifications] Registration failed:', error);
      res.status(500).json({ error: 'Failed to register token' });
    }
  })
);

/**
 * Get notification status
 */
router.get(
  '/status',
  asyncWrapper(async (req: Request, res: Response) => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ error: 'Unauthorized' });
      }

      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: {
          notificationsEnabled: true,
          expoPushToken: true,
          expoPlatform: true,
          expoTokenUpdatedAt: true,
          oneSignalEnabled: true
        }
      });

      if (!user) {
        return res.status(404).json({ error: 'User not found' });
      }

      res.status(200).json({
        success: true,
        status: user
      });
    } catch (error: any) {
      console.error('[Notifications] Status check failed:', error);
      res.status(500).json({ error: 'Failed to get status' });
    }
  })
);

/**
 * Update notification preferences
 */
router.patch(
  '/preferences',
  asyncWrapper(async (req: Request, res: Response) => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ error: 'Unauthorized' });
      }

      const { enabled } = req.body;

      await prisma.user.update({
        where: { id: userId },
        data: {
          notificationsEnabled: enabled !== undefined ? enabled : true
        }
      });

      res.status(200).json({
        success: true,
        message: enabled ? 'Notifications enabled' : 'Notifications disabled'
      });
    } catch (error: any) {
      console.error('[Notifications] Preferences update failed:', error);
      res.status(500).json({ error: 'Failed to update preferences' });
    }
  })
);

export default router;