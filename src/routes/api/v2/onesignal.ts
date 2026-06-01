import { Router } from "express";
import { asyncWrapper } from "@/middleware/asyncWrapper";
import { Request, Response } from "express";
import prisma from "@/config/db/prisma";
import { z } from "zod";

const router = Router();

/**
 * Player ID sync schema
 */
const updatePlayerIdSchema = z.object({
  playerId: z.string().min(1, "Player ID is required"),
  enabled: z.boolean().optional().default(true),
});

/**
 * Update user's OneSignal Player ID
 * @route PATCH /api/v2/onesignal/player-id
 */
router.patch(
  "/player-id",
  asyncWrapper(async (req: Request, res: Response) => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ error: "Unauthorized" });
      }

      // Validate request body
      const { playerId, enabled } = updatePlayerIdSchema.parse(req.body);

      console.log('[OneSignal] Updating Player ID:', { userId, playerId, enabled });

      // Update user record with OneSignal Player ID
      const updatedUser = await prisma.user.update({
        where: { id: userId },
        data: {
          oneSignalPlayerId: playerId,
          oneSignalEnabled: enabled,
        },
        select: {
          id: true,
          email: true,
          oneSignalPlayerId: true,
          oneSignalEnabled: true,
        },
      });

      res.status(200).json({
        success: true,
        message: "OneSignal Player ID updated successfully",
        playerData: updatedUser,
      });
    } catch (error: any) {
      console.error('[OneSignal] Error updating Player ID:', error);

      if (error instanceof z.ZodError) {
        return res.status(400).json({
          error: "Invalid request data",
          details: error.errors,
        });
      }

      res.status(500).json({
        error: "Failed to update OneSignal Player ID",
      });
    }
  })
);

/**
 * Get user's OneSignal configuration
 * @route GET /api/v2/onesignal/player-id
 */
router.get(
  "/player-id",
  asyncWrapper(async (req: Request, res: Response) => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ error: "Unauthorized" });
      }

      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          oneSignalPlayerId: true,
          oneSignalEnabled: true,
        },
      });

      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      res.status(200).json({
        success: true,
        playerData: user,
      });
    } catch (error: any) {
      console.error('[OneSignal] Error fetching Player ID:', error);
      res.status(500).json({
        error: "Failed to fetch OneSignal Player ID",
      });
    }
  })
);

/**
 * Toggle user's notification preferences
 * @route PATCH /api/v2/onesignal/preferences
 */
router.patch(
  "/preferences",
  asyncWrapper(async (req: Request, res: Response) => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ error: "Unauthorized" });
      }

      const { enabled } = req.body;

      console.log('[OneSignal] Updating notification preferences:', { userId, enabled });

      const updatedUser = await prisma.user.update({
        where: { id: userId },
        data: {
          oneSignalEnabled: enabled !== undefined ? enabled : true,
        },
        select: {
          id: true,
          oneSignalPlayerId: true,
          oneSignalEnabled: true,
        },
      });

      res.status(200).json({
        success: true,
        message: enabled ? "Notifications enabled" : "Notifications disabled",
        playerData: updatedUser,
      });
    } catch (error: any) {
      console.error('[OneSignal] Error updating preferences:', error);
      res.status(500).json({
        error: "Failed to update notification preferences",
      });
    }
  })
);

/**
 * Test endpoint for OneSignal notifications (development only)
 * @route POST /api/v2/onesignal/test-notification
 *
 * Can be used in two ways:
 * 1. Authenticated request - sends to logged-in user's Player ID
 * 2. Unauthenticated request - sends to provided Player ID (for testing)
 */
router.post(
  "/test-notification",
  asyncWrapper(async (req: Request, res: Response) => {
    try {
      const { playerId, title, message } = req.body;

      // Allow unauthenticated requests for testing if Player ID is provided
      if (playerId) {
        console.log('[OneSignal] Test notification requested (by Player ID):', { playerId });

        const { sendNotificationToDevice } = await import("@/services/oneSignalService");
        const result = await sendNotificationToDevice(
          playerId,
          title || "Test Notification",
          message || "This is a test notification from Learnrithm"
        );

        if (result.success) {
          return res.status(200).json({
            success: true,
            message: "Test notification sent successfully",
          });
        } else {
          return res.status(500).json({
            error: result.error || "Failed to send test notification",
          });
        }
      }

      // Authenticated request - send to logged-in user
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ error: "Unauthorized - provide playerId or authenticate" });
      }

      if (!title || !message) {
        return res.status(400).json({ error: "Title and message are required" });
      }

      console.log('[OneSignal] Test notification requested (authenticated):', { userId, title, message });

      const { sendNotificationToUser } = await import("@/services/oneSignalService");
      const result = await sendNotificationToUser(userId, title, message);

      if (result.success) {
        res.status(200).json({
          success: true,
          message: "Test notification sent successfully",
        });
      } else {
        res.status(500).json({
          error: result.error || "Failed to send test notification",
        });
      }
    } catch (error: any) {
      console.error('[OneSignal] Error sending test notification:', error);
      res.status(500).json({
        error: "Failed to send test notification",
      });
    }
  })
);

export default router;