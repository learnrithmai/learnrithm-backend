/**
 * Cron Routes
 *
 * Scheduled job endpoints (protected by CRON_SECRET_KEY bearer token):
 *  GET /cron/cleanup-conversations — permanently delete soft-deleted conversations
 */

import { Router, Request, Response } from "express";
import prisma from "@/config/db/prisma";
import { sendEmail } from "@/utils/emailUtils";
import { getAssignmentsNeedingReminder, processReminderBatch, processAllReminders } from "@/services/scheduler/assignmentReminderService";

const router = Router();

/** Middleware: verify CRON_SECRET_KEY bearer token */
function cronAuth(req: Request, res: Response, next: () => void): void {
  const isProduction = process.env.NODE_ENV === "production";
  const authHeader = req.headers.authorization;
  const isAuthorized = authHeader && authHeader === `Bearer ${process.env.CRON_SECRET_KEY}`;

  if (!isProduction && !isAuthorized) {
    res.status(401).json({ error: "Unauthorized or non-production environment" });
    return;
  }
  next();
}

router.get("/cleanup-conversations", cronAuth, async (_req: Request, res: Response) => {
  try {
    const now = new Date();
    console.log(`[Cron] Starting cleanup of deleted conversations at ${now.toISOString()}`);

    const result = await prisma.conversation.deleteMany({
      where: { isDeleted: true, permanentDeletionDate: { lt: now } },
    });

    console.log(`[Cron] Cleanup completed. Deleted ${result.count} conversations.`);

    if (result.count > 100) {
      sendEmail({
        to: process.env.ALERT_EMAIL || "admin@learnrithm.com",
        from: "Learnrithm Cron <noreply@learnrithm.com>",
        subject: "Large Deletion Alert",
        html: `<p>${result.count} conversations were permanently deleted on ${now.toISOString()}</p>`,
      }).catch(() => {});
    }

    res.json({
      success: true,
      deletedCount: result.count,
      message: `Permanently deleted ${result.count} conversations`,
      timestamp: now.toISOString(),
    });
  } catch (error) {
    console.error("[Cron] Error cleaning up deleted conversations:", error);

    sendEmail({
      to: process.env.ALERT_EMAIL || "admin@learnrithm.com",
      from: "Learnrithm Cron <noreply@learnrithm.com>",
      subject: "Error in Cleanup Job",
      html: `<p>An error occurred during the conversation cleanup: ${error instanceof Error ? error.message : "Unknown error"}</p>`,
    }).catch(() => {});

    res.status(500).json({
      error: "Failed to clean up deleted conversations",
      message: error instanceof Error ? error.message : "Unknown error",
    });
  }
});

/** GET /cron/assignment-reminders/test-count - Get count of assignments needing reminders */
router.get("/assignment-reminders/test-count", cronAuth, async (_req: Request, res: Response) => {
  const threeDayCount = (await getAssignmentsNeedingReminder(3)).length;
  const oneDayCount = (await getAssignmentsNeedingReminder(1)).length;
  const dueDayCount = (await getAssignmentsNeedingReminder(0)).length;

  res.json({
    success: true,
    threeDayCount,
    oneDayCount,
    dueDayCount,
    total: threeDayCount + oneDayCount + dueDayCount
  });
});

/** POST /cron/assignment-reminders/process - Process one batch of reminders */
router.post("/assignment-reminders/process", cronAuth, async (_req: Request, res: Response) => {
  const threeDayCount = await processReminderBatch(3);
  const oneDayCount = await processReminderBatch(1);
  const dueDayCount = await processReminderBatch(0);

  res.json({
    success: true,
    threeDayCount,
    oneDayCount,
    dueDayCount,
    total: threeDayCount + oneDayCount + dueDayCount
  });
});

export default router;
