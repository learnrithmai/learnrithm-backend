import { Router } from "express";
import { sendParentSubscriptionReminders } from "@/services/scheduler/parentSubscriptionReminderService";
import { asyncWrapper } from "@/middleware/asyncWrapper";
import { Request, Response } from "express";

const router = Router({ mergeParams: true });

// Test endpoint to trigger parent subscription reminders manually
router.post(
  "/trigger-parent-reminders",
  asyncWrapper(async (_req: Request, res: Response) => {
    try {
      await sendParentSubscriptionReminders();
      res.status(200).json({
        success: true,
        message: "Parent subscription reminders triggered successfully",
      });
    } catch (error: unknown) {
      const err = error as Error;
      res.status(500).json({
        success: false,
        message: "Failed to trigger parent subscription reminders",
        error: err.message,
      });
    }
  })
);

export default router;
