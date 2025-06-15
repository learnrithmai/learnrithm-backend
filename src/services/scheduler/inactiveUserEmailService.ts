/**
 * Inactive User Email Service
 * 
 * This service handles sending personalized re-engagement emails to users who have been inactive for 14+ days.
 * It schedules emails to be sent between 8am-12pm, with batches of max 100 emails per minute at randomized intervals.
 * 
 * Testing endpoints are available at:
 * - GET /api/v2/test/inactive-users/count
 * - POST /api/v2/test/inactive-users/process-batch
 * - POST /api/v2/test/inactive-users/process-all
 * - POST /api/v2/test/email/reengagement
 * - POST /api/v2/test/inactive-users/start-scheduler
 */

import prisma from "@/config/db/prisma";
import { sendReengagementEmail } from "@/utils/emailUtils";
import logger from "@/utils/chalkLogger";
import { ENV } from "@/validations/envSchema";
import { schedule } from "node-cron";
import { User } from "@prisma/client";
import { validateNotificationType } from "@/types/notification.types";
import { subDays } from "date-fns";

// Configuration for reengagement emails
const INACTIVITY_THRESHOLD_DAYS = 14; // Send emails after 14 days of inactivity
const BATCH_SIZE = 100; // Number of emails to send in each batch
const MIN_WAIT_BETWEEN_BATCHES_MS = 60000; // Wait at least 1 minute between batches
const EMAIL_HOURS = [8, 9, 10, 11, 12]; // Send between 8am-12pm (08:00-12:00)

/**
 * Get users who haven't logged in within the threshold period
 * @param {number} limit Maximum number of users to return
 * @param {number} offset Pagination offset
 * @returns {Promise<User[]>} Array of inactive users
 */
export const getInactiveUsers = async (limit = 100, offset = 0): Promise<User[]> => {
  const cutoffDate = subDays(new Date(), INACTIVITY_THRESHOLD_DAYS);
  
  try {
    // Log the cutoff date for better debugging
    logger.info(`Searching for inactive users before: ${cutoffDate.toISOString()}`);
    
    // Get the notifier IDs to exclude - users who already received a re-engagement email in the last 30 days
    const notifierIds = await prisma.notifier.findMany({
      where: {
        notifyType: "all_user", // Using a valid NotificationType from the schema
        notify: {
          gt: subDays(new Date(), 30)
        }
      },
      select: { userId: true }
    });
    
    const excludeIds = notifierIds.map(n => n.userId);
    logger.info(`Found ${excludeIds.length} users who already received re-engagement emails in the last 30 days`);
    
    // OPTIMIZATION: Only select the minimum fields required for re-engagement emails
    // This avoids schema validation issues with non-nullable fields that might have null values in the DB
    const inactiveUsers = await prisma.user.findMany({
      where: {
        // Logged in before the cutoff date (or never logged in but registered before cutoff)
        OR: [
          {
            lastLogin: {
              lt: cutoffDate
            }
          },
          {
            lastLogin: null,
            createdAt: {
              lt: cutoffDate
            }
          }
        ],
        // Only for verified users who haven't been archived
        isVerified: true,
        archived: false,
        
        // Exclude users who have already received a reengagement email
        id: excludeIds.length > 0 ? { notIn: excludeIds } : undefined
      },
      // OPTIMIZATION: Select only the essential fields to avoid schema validation issues
      // These are the only fields actually needed for sending a personalized email
      select: {
        id: true,          // Required for creating notification records
        email: true,       // Required for sending email
        name: true,        // Used for personalization
        lastLogin: true,   // Used to calculate inactivity duration
        createdAt: true,   // Fallback if lastLogin is null
        country: true,     // Used for personalization if available
      },
      orderBy: {
        // Target users who have been away the longest first
        // NULLS FIRST ensures users who never logged in but registered long ago are prioritized
        lastLogin: 'asc'
      },
      take: limit,
      skip: offset
    });
    
    logger.info(`Found ${inactiveUsers.length} inactive users`);
    
    // Create minimal User objects with only the fields we need
    // This is much more efficient than pulling the entire User object
    const enhancedUsers = inactiveUsers.map(partialUser => ({
      ...partialUser,
      // Add minimum required fields with default values
      howDidYouFindUs: "unknown",   // Required by schema but not needed for emails
      language: "english",          // Required by schema but not needed for emails
      method: "normal",             // Required by schema but not needed for emails
      isVerified: true,             // We already filtered for this
      archived: false               // We already filtered for this
    })) as unknown as User[];
    
    return enhancedUsers;
  } catch (error) {
    logger.error(`Failed to fetch inactive users: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
};

/**
 * Processes a batch of inactive users and sends them reengagement emails
 * @returns {Promise<number>} Number of emails sent
 */
export const processInactiveUserBatch = async (): Promise<number> => {
  try {
    const inactiveUsers = await getInactiveUsers(BATCH_SIZE);
    
    if (inactiveUsers.length === 0) {
      logger.info("No inactive users found who need reengagement emails");
      return 0;
    }
    
    logger.info(`Processing ${inactiveUsers.length} inactive users for reengagement emails`);
    let emailsSent = 0;
    
    for (const user of inactiveUsers) {
      try {        // Users are already enhanced with required fields in getInactiveUsers
        // Calculate days since last login or days since registration if never logged in
        const lastActivity = user.lastLogin || user.createdAt || new Date();
        const daysSinceActivity = Math.round(
          (new Date().getTime() - lastActivity.getTime()) / (1000 * 60 * 60 * 24)
        );
        
        // The daysSinceActivity is calculated here but sendReengagementEmail calculates it internally too
        // Send reengagement email (function expects only the user parameter)
        await sendReengagementEmail(user);
        
        // Record that we sent this email
        await prisma.notifier.create({
          data: {
            userId: user.id,
            email: user.email,
            notifyType: "all_user", // Using an existing notification type for reengagement emails
            notify: new Date(),
          }
        });
        
        emailsSent++;
        
        // Add a small random delay between emails (50-200ms) to avoid overwhelming the email server
        await new Promise(resolve => setTimeout(resolve, 50 + Math.random() * 150));
        
      } catch (error) {
        logger.error(`Error sending reengagement email to ${user.email}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    
    logger.info(`Successfully sent ${emailsSent} reengagement emails`);
    return emailsSent;
    
  } catch (error) {
    logger.error(`Error processing inactive user batch: ${error instanceof Error ? error.message : String(error)}`);
    return 0;
  }
};

/**
 * Continuously processes batches of inactive users until all are processed
 * @returns {Promise<number>} Total number of emails sent
 */
export const processAllInactiveUsers = async (): Promise<number> => {
  let totalEmailsSent = 0;
  let batchSize = BATCH_SIZE;
  let offset = 0;
  let continueProcessing = true;
  
  while (continueProcessing) {
    const emailsSent = await processInactiveUserBatch();
    totalEmailsSent += emailsSent;
    
    if (emailsSent < batchSize) {
      // If we processed fewer users than the batch size, we're done
      continueProcessing = false;
    } else {
      // Otherwise, increment the offset and process the next batch
      offset += batchSize;
      
      // Add a delay between batches to avoid overwhelming the system
      logger.info(`Waiting before processing next batch of inactive users...`);
      await new Promise(resolve => {
        setTimeout(resolve, MIN_WAIT_BETWEEN_BATCHES_MS + (Math.random() * 30000));
      });
    }
  }
  
  return totalEmailsSent;
};

/**
 * Schedule the job to run daily during specified hours
 */
export const scheduleInactiveUserEmails = (): void => {
  // Run daily at a random minute between 0-59 during each of the specified hours
  EMAIL_HOURS.forEach(hour => {
    const randomMinute = Math.floor(Math.random() * 60); // Random minute between 0-59
    
    // cron format: minute hour day month day-of-week
    schedule(`${randomMinute} ${hour} * * *`, async () => {
      logger.info(`Running scheduled inactive user email job at ${hour}:${randomMinute}`);
      const emailsSent = await processInactiveUserBatch();
      logger.info(`Completed scheduled job. Sent ${emailsSent} reengagement emails`);
    });
    
    logger.info(`Scheduled inactive user email job to run at ${hour}:${randomMinute} daily`);
  });
};

// Export a function to initialize the scheduler
export const initInactiveUserEmailScheduler = (forceStart: boolean = false): void => {
  // Only run in production or when explicitly forced to avoid sending emails in dev environments
  if (ENV.NODE_ENV === "production" || forceStart) {
    scheduleInactiveUserEmails();
    logger.info("Inactive user email scheduler initialized");
  } else {
    logger.info("Inactive user email scheduler not started (not in production)");
  }

  // Always enable test endpoints regardless of environment
  logger.info("Inactive user email test endpoints are available at /api/v2/test/inactive-users/*");
};
