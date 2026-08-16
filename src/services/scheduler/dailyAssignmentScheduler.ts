/**
 * Professor Jerry — daily assignment scheduler. node-cron hourly tick that runs
 * the daily generator for the cohort of users whose local hour == TARGET. The
 * generator (and the adaptive engine beneath it) is idempotent per (user, local
 * day), so repeat fires / multiple instances do not duplicate assignments.
 */
import cron from 'node-cron';
import { runDailyAssignmentGenerationForCohort } from '@/services/scheduler/dailyAssignmentGenerator';
import logger from '@/utils/chalkLogger';

let registered = false;

export function initDailyAssignmentScheduler(): void {
  if (registered) {
    logger.info('DailyAssignments', 'already registered — skipping');
    return;
  }
  registered = true;
  // Hourly tick at :14 (off the hour). Cohort filter inside picks users at their local target hour.
  cron.schedule('14 * * * *', async () => {
    try {
      const stats = await runDailyAssignmentGenerationForCohort();
      logger.info('DailyAssignments', `tick complete: ${JSON.stringify(stats)}`);
    } catch (err) {
      logger.error('DailyAssignments', `tick failed: ${err instanceof Error ? err.message : err}`);
    }
  });
  logger.info('DailyAssignments', 'scheduler registered (hourly tick at :14)');
}
