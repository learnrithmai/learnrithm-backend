/**
 * Professor Jerry — pending-assignment reminders (sub-project 7). Hourly node-cron
 * tick that finds adaptive assignments approaching/past their due date that the
 * student hasn't started, and sends a personalised Jerry email (pushes live in
 * services/notifications/studyPushes.ts).
 * Idempotent: marks `reminder1DayAt` when reminded so the same assignment is
 * never reminded twice. (No BullMQ — matches the codebase; idempotency at the
 * data layer makes repeat fires safe.)
 */
import prisma from '@/config/db/prisma';
import cron from 'node-cron';
import { sendJerryReminderEmail } from '@/services/mastery/professorJerryComms';
import logger from '@/utils/chalkLogger';

const REMINDER_WINDOW_DAYS = 2; // remind when due within 2 days (or overdue)

export async function runJerryReminders(): Promise<{ reminded: number; skipped: number; errors: number }> {
  const stats = { reminded: 0, skipped: 0, errors: 0 };
  const fourteenDaysAgo = new Date(Date.now() - 14 * 86_400_000);

  // All pending adaptive assignments (status 'assigned' = not started).
  // Don't remind until 2 days after creation (new-assignment email covers day 1).
  // Stop nagging after 14 days overdue.
  const pending = await prisma.assignment.findMany({
    where: {
      status: 'assigned',
      idempotencyKey: { startsWith: 'adaptive:' },
      // ONE reminder per assignment, fired when it's due within 24h (or overdue
      // up to 14 days) — with 2 assignments/week the old every-2-days cadence
      // would have spammed active students (~21 reminder emails/week).
      dueDate: { gte: fourteenDaysAgo, lte: new Date(Date.now() + REMINDER_WINDOW_DAYS * 86_400_000) },
    },
    select: { id: true, userId: true, userEmail: true, title: true, courseName: true, dueDate: true, reminder1DayAt: true },
    take: 200,
  });

  // Filter: NEVER reminded before (one reminder per assignment, lifetime).
  const toRemind = pending.filter((a) => !a.reminder1DayAt);

  for (const a of toRemind) {
    try {
      const user = await prisma.user.findUnique({ where: { id: a.userId }, select: { name: true, email: true } });
      const topic = a.courseName || 'this topic';
      const daysUntilDue = Math.ceil((a.dueDate.getTime() - Date.now()) / 86_400_000);

      // Personalised email with days-remaining countdown + emotional Jerry voice.
      await sendJerryReminderEmail({
        userEmail: a.userEmail || user?.email || '',
        userName: user?.name || 'there',
        assignmentId: a.id,
        assignmentTitle: a.title,
        topic,
        dueDate: a.dueDate,
        daysUntilDue,
      });

      // Deliverability pacing: 1.5-5s jitter between reminder emails caps the
      // batch around 12-40/min (industry-safe for a 200-email tick) — mailbox
      // providers flag burst sending far more than steady, spread-out volume.
      await new Promise((r) => setTimeout(r, 1500 + Math.random() * 3500));

      // Push leg retired: due pushes (3 days / 1 day / due day, with the real
      // title, time left and minutes of work) now come from
      // services/notifications/studyPushes.ts. This job keeps the email only.

      // Mark reminded (timestamp used for the 2-day cadence check).
      await prisma.assignment.update({ where: { id: a.id }, data: { reminder1DayAt: new Date() } as any });
      stats.reminded++;
    } catch (err) {
      stats.errors++;
      logger.error('JerryReminders', `failed for assignment ${a.id}: ${err}`);
    }
  }

  logger.info('JerryReminders', `reminded=${stats.reminded} errors=${stats.errors}`);
  return stats;
}

let registered = false;
export function initAssignmentReminderJerryScheduler(): void {
  if (registered) { logger.info('JerryReminders', 'already registered — skipping'); return; }
  registered = true;
  // Hourly tick at :23 (off the hour, like the other schedulers).
  cron.schedule('23 * * * *', async () => {
    try {
      const stats = await runJerryReminders();
      logger.info('JerryReminders', `tick complete: ${JSON.stringify(stats)}`);
    } catch (err) {
      logger.error('JerryReminders', `tick failed: ${err instanceof Error ? err.message : err}`);
    }
  });
  logger.info('JerryReminders', 'scheduler registered (hourly tick at :23)');
}
