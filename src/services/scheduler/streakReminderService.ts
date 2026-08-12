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
import { localHour, localDayString } from "@/utils/streakEngine";
import * as notificationRouter from "@/services/notificationRouter";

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
    scheduleEveningStreakSweep();
    logger.info("Streak reminder scheduler initialized");
  } else {
    logger.info("Streak reminder scheduler not started (not in production)");
  }
};

// ─── Evening streak sweep (timezone-aware) ───────────────────────────────────

/**
 * Evening sweep: remind users whose LOCAL hour is 20 (8pm) and who have NOT
 * been active yet today (their TZ) to open the app and save their streak.
 *
 * IMPORTANT: the streak lives on `UserProgress.currentStreak/lastActive`.
 * The legacy `User.currentStreak`/`lastStreakDate` fields are NEVER written by
 * the new streak engine and must not be read here (ghost fields).
 *
 * Runs hourly; each run only acts on users whose current local hour is exactly
 * 20, so every timezone is covered at its own 8pm regardless of UTC offset.
 */
export const processEveningStreakSweep = async (): Promise<number> => {
  const now = new Date();

  try {
    // Candidates: push-enabled users with an Expo token OR OneSignal enabled.
    const candidates = await prisma.user.findMany({
      where: {
        archived: false,
        notificationsEnabled: true,
        OR: [
          { expoPushToken: { not: null } },
          { oneSignalEnabled: true },
        ],
      },
      select: { id: true, email: true, timezone: true },
      take: 1000,
    });

    if (candidates.length === 0) return 0;

    // Pull each candidate's progress row (streak source of truth). User has no
    // Prisma relation to UserProgress, so we batch the lookup by userId.
    const progressRows = await prisma.userProgress.findMany({
      where: {
        userId: { in: candidates.map((c) => c.id) },
        currentStreak: { gte: 1 },
      },
      select: { userId: true, currentStreak: true, lastActive: true },
    });
    const progressByUserId = new Map(progressRows.map((p) => [p.userId, p]));

    let sent = 0;
    for (const user of candidates) {
      const tz = user.timezone ?? null;
      // Only fire at the user's local 8pm (hour 20).
      if (localHour(now, tz) !== 20) continue;

      const progress = progressByUserId.get(user.id);
      if (!progress) continue; // no streak / no progress row

      const streak = Number(progress.currentStreak ?? 0);
      if (streak < 1) continue;

      // Already active today (their TZ)? Skip.
      const todayStr = localDayString(now, tz);
      const lastActive = progress.lastActive
        ? new Date(progress.lastActive)
        : null;
      if (lastActive && localDayString(lastActive, tz) === todayStr) continue;

      // Already reminded this evening? Skip (Notifier.notify is @db.Date so the
      // gte-today check is robust to the date-only storage).
      const alreadyReminded = await prisma.notifier.findFirst({
        where: {
          userId: user.id,
          notifyType: "streak_reminder_evening",
          notify: { gte: startOfDay(now) },
        },
        select: { id: true },
      });
      if (alreadyReminded) continue;

      const title = "🔥 Don't lose your streak!";
      const message = `🔥 Don't lose your ${streak}-day streak! Open Learnrithm to keep it alive.`;

      await notificationRouter.sendNotification(
        notificationRouter.NotificationType.STREAK_REMINDER,
        user.id,
        title,
        message,
        { type: "streak_reminder", streak },
      );

      await prisma.notifier.create({
        data: {
          userId: user.id,
          email: user.email,
          notifyType: "streak_reminder_evening",
          notify: now,
        },
      });

      sent++;
      // Tiny jitter to spread load.
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    logger.info(`[EveningStreakSweep] sent ${sent} reminders`);
    return sent;
  } catch (error) {
    logger.error(
      `[EveningStreakSweep] failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 0;
  }
};

/**
 * Schedule the evening streak sweep. Runs at :05 of every hour so that for any
 * given UTC offset some run catches the user at local hour 20.
 */
export const scheduleEveningStreakSweep = (): void => {
  schedule("5 * * * *", async () => {
    logger.info("[EveningStreakSweep] hourly tick");
    await processEveningStreakSweep();
  });
  logger.info("Scheduled evening streak sweep for :05 of every hour");
};