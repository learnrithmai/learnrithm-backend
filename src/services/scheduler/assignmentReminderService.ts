/**
 * Assignment Reminder Service
 *
 * Sends reminder emails before assignment due dates.
 * Follows pattern from inactiveUserEmailService.ts
 */

import prisma from "@/config/db/prisma";
import { sendReminderEmail } from "@/utils/assignmentEmailUtils";
import logger from "@/utils/chalkLogger";
import { ENV } from "@/validations/envSchema";
import { schedule } from "node-cron";
import { subDays, startOfDay } from "date-fns";

// Configuration
const BATCH_SIZE = 50;
const MIN_WAIT_BETWEEN_EMAILS_MS = 2000;
const EMAIL_HOURS = [9, 10, 11, 12];

/**
 * Get assignments needing reminder (3 days, 1 day, or due day)
 */
export const getAssignmentsNeedingReminder = async (
  daysOffset: 3 | 1 | 0,
  limit = 50,
  offset = 0
): Promise<any[]> => {
  const targetDate = subDays(startOfDay(new Date()), daysOffset);
  const startDate = startOfDay(targetDate);
  const endDate = new Date(startDate);
  endDate.setHours(23, 59, 59, 999);

  // Determine which reminder field to check
  const reminderField = daysOffset === 3 ? 'reminder3DaysAt' : daysOffset === 1 ? 'reminder1DayAt' : 'reminderDueAt';

  try {
    const assignments = await prisma.assignment.findMany({
      where: {
        dueDate: { gte: startDate, lte: endDate },
        status: { in: ['sent', 'pending'] },
        // Check if this reminder hasn't been sent yet
        [reminderField]: null
      },
      select: {
        id: true,
        title: true,
        courseName: true,
        dueDate: true,
        userId: true,
        userEmail: true,
      },
      take: limit,
      skip: offset,
      orderBy: { dueDate: 'asc' }
    });

    return assignments;
  } catch (error) {
    logger.error(`Failed to fetch assignments for ${daysOffset}-day reminder:`, error instanceof Error ? error.message : String(error));
    return [];
  }
};

/**
 * Process a batch of reminder emails
 */
export const processReminderBatch = async (daysOffset: 3 | 1 | 0): Promise<number> => {
  const assignments = await getAssignmentsNeedingReminder(daysOffset);

  if (assignments.length === 0) {
    logger.info(`No assignments need ${daysOffset}-day reminder`);
    return 0;
  }

  logger.info(`Processing ${assignments.length} assignments for ${daysOffset}-day reminder`);

  let emailsSent = 0;
  const reminderField = daysOffset === 3 ? 'reminder3DaysAt' : daysOffset === 1 ? 'reminder1DayAt' : 'reminderDueAt';

  for (const assignment of assignments) {
    try {
      // Get user details
      const user = await prisma.user.findUnique({
        where: { id: assignment.userId },
        select: { name: true }
      });

      const userName = user?.name || assignment.userEmail.split('@')[0];
      const reminderType = daysOffset === 3 ? '3-days' : daysOffset === 1 ? '1-day' : 'due-day';

      await sendReminderEmail({
        userEmail: assignment.userEmail,
        userName,
        assignmentId: assignment.id,
        assignmentTitle: assignment.title,
        courseName: assignment.courseName,
        dueDate: assignment.dueDate,
        submissionUrl: `${ENV.CLIENT_URL}/dashboard/assignments/${assignment.id}/submit`
      }, reminderType);

      // Update reminder timestamp
      await prisma.assignment.update({
        where: { id: assignment.id },
        data: { [reminderField]: new Date() }
      });

      emailsSent++;

      // Add delay between emails
      await new Promise(resolve => setTimeout(resolve, MIN_WAIT_BETWEEN_EMAILS_MS));

    } catch (error) {
      logger.error(`Failed to send reminder for assignment ${assignment.id}:`, error instanceof Error ? error.message : String(error));
    }
  }

  logger.info(`Sent ${emailsSent} ${daysOffset}-day reminder emails`);
  return emailsSent;
};

/**
 * Schedule daily reminder jobs
 */
export const scheduleAssignmentReminders = (): void => {
  // Run daily at random minutes during specified hours
  EMAIL_HOURS.forEach(hour => {
    const randomMinute = Math.floor(Math.random() * 60);

    schedule(`${randomMinute} ${hour} * * *`, async () => {
      logger.info(`Running assignment reminder job at ${hour}:${randomMinute}`);

      // Process all reminder types
      const threeDayCount = await processReminderBatch(3);
      const oneDayCount = await processReminderBatch(1);
      const dueDayCount = await processReminderBatch(0);

      logger.info(`Reminder emails sent: 3-day=${threeDayCount}, 1-day=${oneDayCount}, due-day=${dueDayCount}`);
    });

    logger.info(`Scheduled assignment reminder job to run at ${hour}:${randomMinute} daily`);
  });

  logger.info(`Scheduled ${EMAIL_HOURS.length} assignment reminder jobs`);
};

/**
 * Initialize scheduler
 */
export const initAssignmentReminderScheduler = (forceStart: boolean = false): void => {
  if (ENV.NODE_ENV === "production" || forceStart) {
    scheduleAssignmentReminders();
    logger.info("Assignment reminder scheduler initialized");
  } else {
    logger.info("Assignment reminder scheduler not started (not in production)");
  }
};

/**
 * Process all reminder types in one call (for test endpoint)
 */
export const processAllReminders = async (): Promise<{
  threeDayCount: number;
  oneDayCount: number;
  dueDayCount: number;
  total: number;
}> => {
  const threeDayCount = await processReminderBatch(3);
  const oneDayCount = await processReminderBatch(1);
  const dueDayCount = await processReminderBatch(0);

  return {
    threeDayCount,
    oneDayCount,
    dueDayCount,
    total: threeDayCount + oneDayCount + dueDayCount
  };
};
