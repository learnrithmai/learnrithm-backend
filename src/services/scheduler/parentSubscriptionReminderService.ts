import prisma from "@/config/db/prisma";
import { sendParentSubscriptionReminderEmail } from "@/utils/emailUtils";
import { ENV } from "@/validations/envSchema";
import { format, subDays } from "date-fns";
import logger from "@/utils/chalkLogger";
import { validateNotificationType } from "@/types/notification.types";

/**
 * Service to handle sending subscription reminder emails to parents after child hasn't subscribed for 2 days
 */

// Function to check eligible users and send reminder emails to their parents
export const sendParentSubscriptionReminders = async (): Promise<void> => {
  try {
    logger.info("Starting parent subscription reminder email process");

    // Current time
    const now = new Date();

    // 2 days ago
    const twoDaysAgo = subDays(now, 2);

    // Format dates for logging
    const formattedNow = format(now, "yyyy-MM-dd HH:mm:ss");
    const formattedTwoDaysAgo = format(twoDaysAgo, "yyyy-MM-dd HH:mm:ss");

    logger.info(`Looking for users created between ${formattedTwoDaysAgo} and now (${formattedNow})`);
    // Find users who:
    // 1. Registered around 2 days ago (between 2 days ago and 1.9 days ago)
    // 2. Have a parent's email
    // 3. Are on the free plan
    // 4. Have not yet received a parent subscription reminder    // First, find users who already have parent subscription reminders
    const usersWithReminders = await prisma.notifier.findMany({
      where: {
        notifyType: validateNotificationType("parent_subscription_reminder")
      },
      select: {
        userId: true
      }
    });

    // Get the IDs of users who already have reminders
    const userIdsWithReminders = usersWithReminders.map(notifier => notifier.userId);

    const eligibleUsers = await prisma.user.findMany({
      where: {
        createdAt: {
          lte: subDays(now, 1.9),
          gte: subDays(now, 2.1),
        },
        parentsEmail: {
          not: null,
        },
        plan: "free",
        // Exclude users who already have parent subscription reminders
        id: {
          notIn: userIdsWithReminders
        }
      },
      select: {
        id: true,
        name: true,
        email: true,
        parentsEmail: true,
        age: true,
        createdAt: true
      }
    });

    logger.info(`Found ${eligibleUsers.length} eligible users for parent subscription reminders`);

    // Process each eligible user
    for (const user of eligibleUsers) {
      try {
        // Make sure parentsEmail exists (TypeScript safety)
        if (!user.parentsEmail) {
          logger.warning(`User ${user.id} has no parent email despite query filter`);
          continue;
        }

        logger.info(`Processing user ${user.name} (${user.email}) - parent: ${user.parentsEmail}`);

        // Send the reminder email
        await sendParentSubscriptionReminderEmail(user, user.parentsEmail);        // Create notification record
        await prisma.notifier.create({
          data: {
            userId: user.id,
            email: user.email,
            notifyType: validateNotificationType("parent_subscription_reminder"),
            notify: now,
          }
        });

        logger.info(`Successfully processed parent subscription reminder for ${user.email}`);
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error occurred';
        logger.error(`Error processing parent subscription reminder for user ${user.id} (${user.email}): ${errorMessage}`);
      }
    }

    logger.info("Completed parent subscription reminder email process");
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error occurred';
    logger.error(`Failed to process parent subscription reminders: ${errorMessage}`);
    console.error(error);
  }
};

// Function to start scheduler to run daily
export const initParentSubscriptionReminderScheduler = (): NodeJS.Timeout | null => {
  // Only run in production environment
  if (ENV.NODE_ENV !== "production") {
    logger.info("Parent subscription reminder scheduler not started (not in production)");
    return null;
  }

  logger.info("Starting parent subscription reminder scheduler");

  // Run immediately once
  sendParentSubscriptionReminders()
    .then(() => logger.info("Initial parent subscription reminder check completed"))
    .catch(err => logger.error(`Initial parent subscription reminder check failed: ${err.message}`));

  // Schedule to run once every 24 hours
  const schedulerId = setInterval(async () => {
    await sendParentSubscriptionReminders();
  }, 24 * 60 * 60 * 1000); // 24 hours

  logger.info("Parent subscription reminder scheduler started successfully");

  return schedulerId;
};

export default {
  sendParentSubscriptionReminders,
  initParentSubscriptionReminderScheduler
};
