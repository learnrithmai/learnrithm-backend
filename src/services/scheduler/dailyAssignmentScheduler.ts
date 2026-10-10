/**
 * Professor Jerry — assignment scheduler. Fires TWICE A WEEK (Wednesday +
 * Saturday at 15:00 Nigeria time; WAT = UTC+1, no DST → 14:00 UTC) and runs
 * the generator for ALL active students — 2 assignments/week (Peter's call:
 * students have real school activities). The generator (and the adaptive
 * engine beneath it) is idempotent per (user, local day), so retries /
 * duplicate fires never create duplicate assignments.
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
  // 14:00 UTC = 15:00 WAT (Africa/Lagos has no DST) on WEDNESDAY + SATURDAY
  // only — 2 assignments/week (Peter's call: students have real school).
  // Pinned to UTC explicitly so it holds regardless of the host container's TZ.
  cron.schedule('0 14 * * 3,6', async () => {
    try {
      const stats = await runDailyAssignmentGenerationForCohort();
      logger.info('DailyAssignments', `run complete: ${JSON.stringify(stats)}`);
    } catch (err) {
      logger.error('DailyAssignments', `run failed: ${err instanceof Error ? err.message : err}`);
    }
  }, { timezone: 'Etc/UTC' });
  logger.info('DailyAssignments', 'scheduler registered (Wed + Sat 14:00 UTC = 3pm WAT, 2 assignments/week, all students)');
}
