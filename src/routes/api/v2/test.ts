import { Router } from "express";
import { asyncWrapper } from "@/middleware/asyncWrapper";
import { Request, Response } from "express";
import { checkEmailConfig, sendTestEmail } from "@/controllers/email-test-controller";
import { processAllInactiveUsers, processInactiveUserBatch, getInactiveUsers } from "@/services/scheduler/inactiveUserEmailService";
import { sendReengagementEmail } from "@/utils/emailUtils";
import prisma from "@/config/db/prisma";
import { generatePartnerReferralReports, ReportFrequency } from "@/services/partner";

const router = Router();

/**
 * Route to test email configuration
 * @route GET /api/v2/test/email/config
 * @access Admin
 */
router.get("/email/config", checkEmailConfig);

/**
 * Route to send a test email
 * @route POST /api/v2/test/email/send
 * @access Admin
 */
router.post("/email/send", sendTestEmail);

/**
 * Route to show basic email troubleshooting info
 * @route GET /api/v2/test/email/help
 * @access Admin
 */
router.get(
  "/email/help",
  asyncWrapper(async (req: Request, res: Response) => {
    res.status(200).json({
      emailTroubleshooting: {
        commonIssues: [
          "Authentication failure (wrong username/password)",
          "App password required for Gmail and other providers",
          "2FA blocking login attempt",
          "Wrong port (try 587 instead of 465 or vice versa)",
          "IP restrictions or regional blocks"
        ],
        howToTest: [
          "Use GET /api/v2/test/email/config to verify configuration",
          "Use POST /api/v2/test/email/send to test sending an email",
          "Check server logs for detailed error messages"
        ],
        emailProviderSettings: {
          gmail: {
            host: "smtp.gmail.com",
            port: "587 (TLS) or 465 (SSL)",
            requiresAppPassword: true,
            appPasswordLink: "https://myaccount.google.com/apppasswords"
          },
          zoho: {
            host: "smtp.zoho.com",
            port: "587 (TLS) or 465 (SSL)",
            requiresAppPassword: "Only if 2FA is enabled",
            appPasswordLink: "https://accounts.zoho.com/u/h#security/security_pwd"
          },
          outlook: {
            host: "smtp.office365.com",
            port: "587 (TLS)",
            requiresAppPassword: "Only if 2FA is enabled"
          }
        }
      }
    });
  })
);

/**
 * Route to test inactive user count
 * @route GET /api/v2/test/inactive-users/count
 * @access Admin
 */
router.get("/inactive-users/count", asyncWrapper(async (req: Request, res: Response) => {
  try {
    // Use a higher limit to get a good overview of all inactive users
    const inactiveUsers = await getInactiveUsers(1000, 0);
    
    if (inactiveUsers.length === 0) {
      return res.status(200).json({
        success: true,
        count: 0,
        message: "No inactive users found"
      });
    }
    
    // Analyze the data for better insights
    const withLastLogin = inactiveUsers.filter(user => user.lastLogin).length;
    const withoutLastLogin = inactiveUsers.length - withLastLogin;
    
    // Calculate inactivity statistics
    const inactivityDays = inactiveUsers.map(user => {
      const lastActivity = user.lastLogin || user.createdAt;
      // Handle potential null case for both lastLogin and createdAt
      if (!lastActivity) {
        return 0; // Default to 0 days if we can't determine inactivity
      }
      const diffInMs = new Date().getTime() - lastActivity.getTime();
      return Math.round(diffInMs / (1000 * 60 * 60 * 24));
    });
    
    // Find min, max, and average days
    const minDays = Math.min(...inactivityDays);
    const maxDays = Math.max(...inactivityDays);
    const avgDays = inactivityDays.reduce((sum, days) => sum + days, 0) / inactivityDays.length;
    
    res.status(200).json({
      success: true,
      count: inactiveUsers.length,
      statistics: {
        withLastLogin,
        withoutLastLogin,
        inactivityRange: {
          min: minDays,
          max: maxDays,
          avg: Math.round(avgDays)
        }
      },
      message: `Found ${inactiveUsers.length} users inactive for more than 14 days`
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: `Error getting inactive users: ${error instanceof Error ? error.message : String(error)}`
    });
  }
}));

/**
 * Route to test inactive user batch processing
 * @route POST /api/v2/test/inactive-users/process-batch
 * @access Admin
 */
router.post("/inactive-users/process-batch", asyncWrapper(async (req: Request, res: Response) => {
  try {
    const emailsSent = await processInactiveUserBatch();
    res.status(200).json({
      success: true,
      processed: emailsSent,
      message: `Processed ${emailsSent} inactive users`
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: `Error processing inactive users: ${error instanceof Error ? error.message : String(error)}`
    });
  }
}));

/**
 * Route to test sending all inactive user emails
 * @route POST /api/v2/test/inactive-users/process-all
 * @access Admin
 */
router.post("/inactive-users/process-all", asyncWrapper(async (req: Request, res: Response) => {
  try {
    const emailsSent = await processAllInactiveUsers();
    res.status(200).json({
      success: true,
      processed: emailsSent,
      message: `Processed all inactive users: ${emailsSent} emails sent`
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: `Error processing all inactive users: ${error instanceof Error ? error.message : String(error)}`
    });
  }
}));

/**
 * Route to test sending a single re-engagement email
 * @route POST /api/v2/test/email/reengagement
 * @access Admin
 */
router.post("/email/reengagement", asyncWrapper(async (req: Request, res: Response) => {
  try {
    const { email, daysSinceLogin = 21 } = req.body;
    
    if (!email) {
      return res.status(400).json({ 
        success: false, 
        message: "Email is required" 
      });
    }
    
    // First, check if the user exists in the database
    const dbUser = await prisma.user.findFirst({
      where: { email },
      select: {
        id: true,
        email: true,
        name: true,
        lastLogin: true,
        createdAt: true,
        country: true
      }
    });
    
    if (!dbUser) {
      return res.status(404).json({ 
        success: false, 
        message: "User not found" 
      });
    }
    
    // Create a complete user object with default values for required fields
    const enhancedUser = {
      ...dbUser,
      name: dbUser.name || "there",
      howDidYouFindUs: "search", // Add a default value for the required field
      userType: "student", // Add a default user type for test purposes
      // Add any other required fields that might be null but are non-nullable in the schema
      isVerified: true,
      archived: false,
      method: "normal"
    };
    
    await sendReengagementEmail(enhancedUser, daysSinceLogin);
    
    res.status(200).json({
      success: true,
      message: `Test re-engagement email sent to ${email}`
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: `Error sending test re-engagement email: ${error instanceof Error ? error.message : String(error)}`
    });
  }
}));

/**
 * Route to force start the inactive user email scheduler
 * @route POST /api/v2/test/inactive-users/start-scheduler
 * @access Admin
 */
router.post("/inactive-users/start-scheduler", asyncWrapper(async (req: Request, res: Response) => {
  try {
    // Import directly here to avoid circular dependencies
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { initInactiveUserEmailScheduler } = require("@/services/scheduler/inactiveUserEmailService");
    
    // Force start the scheduler
    initInactiveUserEmailScheduler(true);
    
    res.status(200).json({
      success: true,
      message: "Inactive user email scheduler has been started"
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: `Error starting inactive user email scheduler: ${error instanceof Error ? error.message : String(error)}`
    });
  }
}));

/**
 * Route to test subscription follow-up email count
 * @route GET /api/v2/test/subscription-followup/count
 * @access Admin
 */
router.get("/subscription-followup/count", asyncWrapper(async (req: Request, res: Response) => {
  try {
    // Import directly here to avoid circular dependencies
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { getNonSubscribedUsers } = require("@/services/scheduler/subscriptionFollowUpService");
    
    // Use a higher limit to get a good overview
    const users = await getNonSubscribedUsers(1000, 0);
    
    res.status(200).json({
      success: true,
      count: users.length,
      message: `Found ${users.length} users who are eligible for subscription follow-up emails`
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: `Error counting subscription follow-up users: ${error instanceof Error ? error.message : String(error)}`
    });
  }
}));

/**
 * Route to test processing a batch of subscription follow-up emails
 * @route POST /api/v2/test/subscription-followup/process-batch
 * @access Admin
 */
router.post("/subscription-followup/process-batch", asyncWrapper(async (req: Request, res: Response) => {
  try {
    // Import directly here to avoid circular dependencies
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { processNonSubscribedUsersBatch } = require("@/services/scheduler/subscriptionFollowUpService");
    
    const emailsSent = await processNonSubscribedUsersBatch();
    
    res.status(200).json({
      success: true,
      processed: emailsSent,
      message: `Processed ${emailsSent} subscription follow-up emails`
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: `Error processing subscription follow-up batch: ${error instanceof Error ? error.message : String(error)}`
    });
  }
}));

/**
 * Route to test sending a single subscription follow-up email
 * @route POST /api/v2/test/email/subscription-followup
 * @access Admin
 */
router.post("/email/subscription-followup", asyncWrapper(async (req: Request, res: Response) => {
  try {
    const { email, daysSinceRegistration = 2 } = req.body;
    
    if (!email) {
      return res.status(400).json({ 
        success: false, 
        message: "Email is required" 
      });
    }
    
    // Check if the user exists
    const dbUser = await prisma.user.findFirst({
      where: { email },
      select: {
        id: true,
        email: true,
        name: true,
        createdAt: true,
        country: true,
        whoAreYou: true,
        howDidYouFindUs: true,
        age: true
      }
    });
    
    if (!dbUser) {
      return res.status(404).json({ 
        success: false, 
        message: "User not found" 
      });
    }
    
    // Import directly here to avoid circular dependencies
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { sendSubscriptionFollowUpEmail } = require("@/utils/emailUtils");
    
    await sendSubscriptionFollowUpEmail(dbUser, daysSinceRegistration);
    
    res.status(200).json({
      success: true,
      message: `Test subscription follow-up email sent to ${email}`
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: `Error sending test subscription follow-up email: ${error instanceof Error ? error.message : String(error)}`
    });
  }
}));

/**
 * Route to force start the subscription follow-up scheduler
 * @route POST /api/v2/test/subscription-followup/start-scheduler
 * @access Admin
 */
router.post("/subscription-followup/start-scheduler", asyncWrapper(async (req: Request, res: Response) => {
  try {
    // Import directly here to avoid circular dependencies
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { initSubscriptionFollowUpScheduler } = require("@/services/scheduler/subscriptionFollowUpService");
    
    // Force start the scheduler
    initSubscriptionFollowUpScheduler(true);
    
    res.status(200).json({
      success: true,
      message: "Subscription follow-up email scheduler has been started"
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: `Error starting subscription follow-up scheduler: ${error instanceof Error ? error.message : String(error)}`
    });
  }
}));

/**
 * Route to manually trigger partner referral reports
 * @route POST /api/v2/test/partner-referrals/generate
 * @access Admin
 */
router.post(
  "/partner-referrals/generate",
  asyncWrapper(async (req: Request, res: Response) => {
    try {
      const { frequency } = req.body;
      
      if (!frequency || !['daily', 'weekly', 'monthly', 'yearly'].includes(frequency)) {
        return res.status(400).json({
          success: false,
          message: 'Invalid frequency. Must be one of: daily, weekly, monthly, yearly'
        });
      }
      
      console.log(`[TEST] Manually generating ${frequency} partner referral reports`);
      
      // Generate the reports with isManualTrigger set to true for testing
      await generatePartnerReferralReports(frequency as ReportFrequency, true);
      
      res.status(200).json({
        success: true,
        message: `Successfully generated ${frequency} partner referral reports`
      });
    } catch (error) {
      console.error('Error generating partner referral reports:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to generate partner referral reports',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  })
);

export default router;
