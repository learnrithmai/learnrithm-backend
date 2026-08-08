/**
 * Streak Reminder Service
 *
 * Sends push notifications to users who haven't studied today to maintain their learning streak.
 * Runs daily to identify users with active streaks who haven't engaged with the app today.
 */

import prisma from "@/config/db/prisma";
import logger from "@/utils/chalkLogger";
import { ENV } from "@/validations/envSchema";
import { schedule } from "node-cron";
import { subDays, startOfDay, endOfDay } from "date-fns";
import { notifyStreakReminder, notifyStreakMilestone } from "@/services/oneSignalService";

// Configuration for streak reminders
const STREAK_REMINDER_HOURS = [9, 12, 18]; // Send at 9am, 12pm, and 6pm
const BATCH_SIZE = 50; // Number of notifications to send in each batch
const MIN_WAIT_BETWEEN_BATCHES_MS = 60000; // Wait at least 1 minute between batches

// Milestone streaks to celebrate
const STREAK_MILESTONES = [7, 14, 30, 60, 90, 180, 365];

/**
 * Get users who have active streaks but haven't studied today
 */
export const getUsersNeedingStreakReminder = async (limit = 50, offset = 0) => {
  const today = startOfDay(new Date());
  const yesterday = subDays(today, 1);

  try {
    logger.info(`Finding users with active streaks who haven't studied today: ${today.toISOString()}`);

    // Get users who:
    // 1. Have a current streak of at least 2 days
    // 2. Haven't studied today (no courses, quizzes, or other activity today)
    // 3. Have push notifications enabled
    // 4. Haven't received a streak reminder in the last 24 hours
    const usersNeedingReminder = await prisma.user.findMany({
      where: {
        currentStreak: {
          gte: 2, // Only remind users with at least a 2-day streak
        },
        oneSignalEnabled: true,
        archived: false,
        NOT: {
          // Exclude users who've already been reminded today
          id: {
            in: await prisma.notifier.findMany({
              where: {
                notifyType: "streak_reminder",
                notify: {
                  gte: today
                }
              },
              select: { userId: true }
            }).then(notifiers => notifiers.map(n => n.userId))
          }
        }
      },
      select: {
        id: true,
        email: true,
        name: true,
        currentStreak: true,
        longestStreak: true,
        lastStreakDate: true,
        oneSignalPlayerId: true,
      },
      orderBy: {
        currentStreak: 'desc' // Prioritize users with longer streaks
      },
      take: limit,
      skip: offset
    });

    // Filter out users who have already studied today by checking recent activity
    const usersWhoHaventStudiedToday = [];
    for (const user of usersNeedingReminder) {
      const hasActivityToday = await hasUserActivityToday(user.id);
      if (!hasActivityToday) {
        usersWhoHaventStudiedToday.push(user);
      }
    }

    logger.info(`Found ${usersWhoHaventStudiedToday.length} users with active streaks who haven't studied today`);
    return usersWhoHaventStudiedToday;
  } catch (error) {
    logger.error(`Failed to fetch users needing streak reminder: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
};

/**
 * Check if a user has had any activity today (courses, quizzes, etc.)
 */
const hasUserActivityToday = async (userId: string): Promise<boolean> => {
  const today = startOfDay(new Date());
  const endOfToday = endOfDay(new Date());

  try {
    // Check for any course activity today
    // Note: Course.userId is Json? in the schema, so we cast the string filter
    const coursesToday = await prisma.course.findFirst({
      where: {
        userId: userId as any,
        createdAt: {
          gte: today,
          lte: endOfToday
        }
      }
    });

    if (coursesToday) return true;

    // Check for any quiz activity today
    const quizzesToday = await prisma.quizResult.findFirst({
      where: {
        userId: userId,
        createdAt: {
          gte: today,
          lte: endOfToday
        }
      }
    });

    if (quizzesToday) return true;

    // Check for any course progress updates today
    const progressToday = await prisma.userProgress.findFirst({
      where: {
        userId: userId,
        lastActive: {
          gte: today,
          lte: endOfToday
        }
      }
    });

    if (progressToday) return true;

    return false;
  } catch (error) {
    logger.error(`Failed to check user activity for ${userId}: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
};

/**
 * Process a batch of users who need streak reminders
 */
export const processStreakReminderBatch = async (): Promise<number> => {
  try {
    const users = await getUsersNeedingStreakReminder(BATCH_SIZE);

    if (users.length === 0) {
      logger.info("No users found who need streak reminders");
      return 0;
    }

    logger.info(`Processing ${users.length} users for streak reminders`);
    let notificationsSent = 0;

    for (const user of users) {
      try {
        // Check if they've reached a milestone
        if (STREAK_MILESTONES.includes(Number(user.currentStreak)) && Number(user.currentStreak) > Number(user.longestStreak) - 1) {
          // Send milestone notification
          await notifyStreakMilestone(user.id, Number(user.currentStreak));
          logger.info(`Sent streak milestone notification to ${user.email} for ${user.currentStreak} days`);
        } else {
          // Send regular streak reminder
          await notifyStreakReminder(user.id);
          logger.info(`Sent streak reminder to ${user.email} (streak: ${user.currentStreak} days)`);
        }

        // Record that we sent this notification
        await prisma.notifier.create({
          data: {
            userId: user.id,
            email: user.email,
            notifyType: "streak_reminder",
            notify: new Date(),
          }
        });

        notificationsSent++;

        // Add a small delay between notifications
        await new Promise(resolve => setTimeout(resolve, 50 + Math.random() * 150));

      } catch (error) {
        logger.error(`Error sending streak reminder to ${user.email}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    logger.info(`Successfully sent ${notificationsSent} streak reminders`);
    return notificationsSent;

  } catch (error) {
    logger.error(`Error processing streak reminder batch: ${error instanceof Error ? error.message : String(error)}`);
    return 0;
  }
};

/**
 * Continuously process batches of users needing streak reminders
 */
export const processAllStreakReminders = async (): Promise<number> => {
  let totalNotificationsSent = 0;
  const batchSize = BATCH_SIZE;
  let continueProcessing = true;

  while (continueProcessing) {
    const notificationsSent = await processStreakReminderBatch();
    totalNotificationsSent += notificationsSent;

    if (notificationsSent < batchSize) {
      // If we processed fewer users than the batch size, we're done
      continueProcessing = false;
    } else {
      // Add a delay between batches
      logger.info(`Waiting before processing next batch of streak reminders...`);
      await new Promise(resolve => {
        setTimeout(resolve, MIN_WAIT_BETWEEN_BATCHES_MS + (Math.random() * 30000));
      });
    }
  }

  return totalNotificationsSent;
};

/**
 * Schedule the streak reminder job to run at specific hours
 */
export const scheduleStreakReminders = (): void => {
  // Run at specific hours each day with random minutes to make it less predictable
  STREAK_REMINDER_HOURS.forEach(hour => {
    const randomMinute = Math.floor(Math.random() * 60);

    // cron format: minute hour day month day-of-week
    schedule(`${randomMinute} ${hour} * * *`, async () => {
      logger.info(`Running scheduled streak reminder job at ${hour}:${randomMinute}`);
      const notificationsSent = await processStreakReminderBatch();
      logger.info(`Completed streak reminder job. Sent ${notificationsSent} notifications`);
    });

    logger.info(`Scheduled streak reminder job to run at ${hour}:${randomMinute} daily`);
  });
};

/**
 * Initialize the streak reminder scheduler
 */
export const initStreakReminderScheduler = (forceStart: boolean = false): void => {
  // Only run in production or when explicitly forced
  if (ENV.NODE_ENV === "production" || forceStart) {
    scheduleStreakReminders();
    logger.info("Streak reminder scheduler initialized");
  } else {
    logger.info("Streak reminder scheduler not started (not in production)");
  }
};