import { Router } from "express";
import { asyncWrapper } from "@/middleware/asyncWrapper";
import { Request, Response } from "express";
import { sendParentSubscriptionReminderEmail } from "@/utils/emailUtils";

const router = Router({ mergeParams: true });

// Test endpoint to send a parent subscription reminder email manually
router.post(
  "/send-parent-reminder",
  asyncWrapper(async (req: Request, res: Response) => {
    try {
      const { childName, childEmail, parentEmail, age } = req.body;
      
      if (!childName || !childEmail || !parentEmail) {
        return res.status(400).json({
          success: false,
          message: "Missing required fields: childName, childEmail, parentEmail"
        });
      }
      
      // Create a simple user object
      const childUser = {
        name: childName,
        email: childEmail,
        age: age || 16
      };
      
      // Send the reminder email
      await sendParentSubscriptionReminderEmail(childUser, parentEmail);
      
      res.status(200).json({
        success: true,
        message: `Parent subscription reminder email sent successfully to ${parentEmail}`,
      });
    } catch (error: any) {
      res.status(500).json({
        success: false,
        message: "Failed to send parent subscription reminder email",
        error: error.message,
      });
    }
  })
);

export default router;
