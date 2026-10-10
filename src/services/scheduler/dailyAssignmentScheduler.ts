/**
 * Professor Jerry — daily assignment scheduler. Fires once daily at 15:00
 * Nigeria time (WAT = UTC+1, no DST → 14:00 UTC) and runs the generator for
 * ALL active students. The generator (and the adaptive engine beneath it) is
 * idempotent per (user, local day), so retries / duplicate fires never create
 * duplicate assignments.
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
  // 14:00 UTC = 15:00 WAT (Africa/Lagos has no DST, so this is 3pm WAT year-round).
  // Pinned to UTC explicitly so it holds regardless of the host container's TZ.
  cron.schedule('0 14 * * *', async () => {
    try {
      const stats = await runDailyAssignmentGenerationForCohort();
      logger.info('DailyAssignments', `daily run complete: ${JSON.stringify(stats)}`);
    } catch (err) {
      logger.error('DailyAssignments', `daily run failed: ${err instanceof Error ? err.message : err}`);
    }
  }, { timezone: 'Etc/UTC' });
  logger.info('DailyAssignments', 'scheduler registered (daily 14:00 UTC = 15:00 WAT, all students)');
}
