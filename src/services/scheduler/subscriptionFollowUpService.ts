/**
 * Subscription Follow-Up Email Service
 * 
 * This service sends personalized follow-up emails from Peter to users who created
 * accounts but haven't subscribed to the Pro plan after 2 days.
 */

import prisma from "@/config/db/prisma";
import { sendSubscriptionFollowUpEmail } from "@/utils/emailUtils";
import logger from "@/utils/chalkLogger";
import { ENV } from "@/validations/envSchema";
import { schedule } from "node-cron";
import { subDays } from "date-fns";

// Configuration for follow-up emails
const FOLLOW_UP_DAYS = 2; // Send emails after 2 days with no subscription
const BATCH_SIZE = 50; // Number of emails to send in each batch
const MIN_WAIT_BETWEEN_BATCHES_MS = 60000; // Wait at least 1 minute between batches
const EMAIL_HOURS = [10, 14, 18]; // Send at 10am, 2pm, and 6pm

/**
 * Get users who registered several days ago but haven't subscribed to Pro
 * @param {number} limit Maximum number of users to return
 * @param {number} offset Pagination offset
 * @returns {Promise<User[]>} Array of users who haven't subscribed to Pro
 */
export const getNonSubscribedUsers = async (limit = 50, offset = 0) => {
  const cutoffDate = subDays(new Date(), FOLLOW_UP_DAYS);
  
  try {
    // Log the cutoff date for better debugging
    logger.info(`Finding users registered before: ${cutoffDate.toISOString()} who haven't subscribed to Pro yet`);
    
    // Get users who have received a follow-up email in the last 30 days
    const notifierIds = await prisma.notifier.findMany({
      where: {
        notifyType: "subscription_followup", // Using a valid NotificationType 
        notify: {
          gt: subDays(new Date(), 30)
        }
      },
      select: { userId: true }
    });
    
    const excludeIds = notifierIds.map(n => n.userId);
    logger.info(`Found ${excludeIds.length} users who already received subscription follow-up emails in the last 30 days`);
      // Find users who:
    // 1. Created accounts before the cutoff date (2 days ago)
    // 2. Have a "free" plan
    // 3. Haven't received a follow-up email in the last 30 days
    const nonSubscribedUsers = await prisma.user.findMany({
      where: {
        createdAt: {
          lt: cutoffDate
        },
        plan: "free",
        isVerified: true,
        archived: false,
        // Allow users with null howDidYouFindUs by not including it in the where clause
        // We'll handle null values when sending the email
        id: excludeIds.length > 0 ? { notIn: excludeIds } : undefined
      },
      // Select only essential fields for personalization
      select: {
        id: true,
        email: true,
        name: true,
        createdAt: true,
        country: true,
        whoAreYou: true,
        // Still select howDidYouFindUs even though some values might be null
        howDidYouFindUs: true,
        age: true
      },
      orderBy: {
        createdAt: 'asc' // Target oldest accounts first
      },
      take: limit,
      skip: offset
    });
    
    logger.info(`Found ${nonSubscribedUsers.length} users who haven't subscribed to Pro after ${FOLLOW_UP_DAYS} days`);
    return nonSubscribedUsers;
  } catch (error) {
    logger.error(`Failed to fetch non-subscribed users: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
};

/**
 * Processes a batch of non-subscribed users and sends them follow-up emails
 * @returns {Promise<number>} Number of emails sent
 */
export const processNonSubscribedUsersBatch = async (): Promise<number> => {
  try {
    const users = await getNonSubscribedUsers(BATCH_SIZE);
    
    if (users.length === 0) {
      logger.info("No users found who need subscription follow-up emails");
      return 0;
    }
    
    logger.info(`Processing ${users.length} non-subscribed users for follow-up emails`);
    let emailsSent = 0;
    
    for (const user of users) {
      try {        // Calculate days since registration
        const createdAt = user.createdAt || new Date();
        const daysSinceRegistration = Math.round(
          (new Date().getTime() - createdAt.getTime()) / (1000 * 60 * 60 * 24)
        );
        
        // Send personalized follow-up email with daysSinceRegistration
        await sendSubscriptionFollowUpEmail(user, daysSinceRegistration);
        
        // Record that we sent this email
        await prisma.notifier.create({
          data: {
            userId: user.id,
            email: user.email,
            notifyType: "subscription_followup",
            notify: new Date(),
          }
        });
        
        emailsSent++;
        
        // Add a small random delay between emails (50-200ms) to avoid overwhelming the email server
        await new Promise(resolve => setTimeout(resolve, 50 + Math.random() * 150));
        
      } catch (error) {
        logger.error(`Error sending subscription follow-up email to ${user.email}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    
    logger.info(`Successfully sent ${emailsSent} subscription follow-up emails`);
    return emailsSent;
    
  } catch (error) {
    logger.error(`Error processing non-subscribed user batch: ${error instanceof Error ? error.message : String(error)}`);
    return 0;
  }
};

/**
 * Continuously processes batches of non-subscribed users until all are processed
 * @returns {Promise<number>} Total number of emails sent
 */
export const processAllNonSubscribedUsers = async (): Promise<number> => {
  let totalEmailsSent = 0;
  const batchSize = BATCH_SIZE;
  let offset = 0;
  let continueProcessing = true;
  
  while (continueProcessing) {
    const emailsSent = await processNonSubscribedUsersBatch();
    totalEmailsSent += emailsSent;
    
    if (emailsSent < batchSize) {
      // If we processed fewer users than the batch size, we're done
      continueProcessing = false;
    } else {
      // Otherwise, increment the offset and process the next batch
      offset += batchSize;
      
      // Add a delay between batches to avoid overwhelming the system
      logger.info(`Waiting before processing next batch of non-subscribed users...`);
      await new Promise(resolve => {
        setTimeout(resolve, MIN_WAIT_BETWEEN_BATCHES_MS + (Math.random() * 30000));
      });
    }
  }
  
  return totalEmailsSent;
};

/**
 * Schedule the job to run at specific hours
 */
export const scheduleSubscriptionFollowUpEmails = (): void => {
  // Run at specific hours each day with random minutes to make it less predictable
  EMAIL_HOURS.forEach(hour => {
    const randomMinute = Math.floor(Math.random() * 60); // Random minute between 0-59
    
    // cron format: minute hour day month day-of-week
    schedule(`${randomMinute} ${hour} * * *`, async () => {
      logger.info(`Running scheduled subscription follow-up email job at ${hour}:${randomMinute}`);
      const emailsSent = await processNonSubscribedUsersBatch();
      logger.info(`Completed scheduled job. Sent ${emailsSent} subscription follow-up emails`);
    });
    
    logger.info(`Scheduled subscription follow-up email job to run at ${hour}:${randomMinute} daily`);
  });
};

// Export a function to initialize the scheduler
export const initSubscriptionFollowUpScheduler = (forceStart: boolean = false): void => {
  // Only run in production or when explicitly forced to avoid sending emails in dev environments
  if (ENV.NODE_ENV === "production" || forceStart) {
    scheduleSubscriptionFollowUpEmails();
    logger.info("Subscription follow-up email scheduler initialized");
  } else {
    logger.info("Subscription follow-up email scheduler not started (not in production)");
  }
};
