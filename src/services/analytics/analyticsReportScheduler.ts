import { CronJob } from 'cron';
import { generateAnalyticsReport } from './analyticsReportService';
import { pinoLog as logger } from '../../config/logging/pinoConfig';
import chalkLogger from '../../utils/chalkLogger';

// Define ReportFrequency enum since it's not exported from Prisma client
export enum ReportFrequency {
  daily = 'daily',
  weekly = 'weekly',
  monthly = 'monthly'
}

// Cron expressions:
// Daily report: Run every day at 23:59 PM
const DAILY_CRON = '59 23 * * *';

// Weekly report: Run every Sunday at 2:00 AM
const WEEKLY_CRON = '0 2 * * 0';

// Monthly report: Run on the 1st day of each month at 3:00 AM
const MONTHLY_CRON = '0 3 1 * *';

/**
 * Initialize analytics report scheduler
 */
export function initAnalyticsReportScheduler(): void {
  try {
    // Schedule daily reports
    new CronJob(
      DAILY_CRON,
      () => {
        logger.info('Running daily analytics report job');
        generateAnalyticsReport(ReportFrequency.daily, false)
          .catch(err => logger.error(`Error in daily analytics report job: ${err.message}`));
      },
      null,
      true,
      'UTC'
    );

    // Schedule weekly reports
    new CronJob(
      WEEKLY_CRON,
      () => {
        logger.info('Running weekly analytics report job');
        generateAnalyticsReport(ReportFrequency.weekly, false)
          .catch(err => logger.error(`Error in weekly analytics report job: ${err.message}`));
      },
      null,
      true,
      'UTC'
    );

    // Schedule monthly reports
    new CronJob(
      MONTHLY_CRON,
      () => {
        logger.info('Running monthly analytics report job');
        generateAnalyticsReport(ReportFrequency.monthly, false)
          .catch(err => logger.error(`Error in monthly analytics report job: ${err.message}`));
      },
      null,
      true,
      'UTC'
    );

    chalkLogger.service('Analytics Scheduler', 'Report scheduler initialized successfully ✓');
  } catch (error) {
    logger.error(`Failed to initialize analytics report scheduler: ${error instanceof Error ? error.message : 'Unknown error'}`);
    throw error;
  }
}

/**
 * Run analytics report manually for testing
 */
export async function runManualReport(frequency: ReportFrequency): Promise<void> {
  try {
    logger.info(`Running manual ${frequency} analytics report`);
    await generateAnalyticsReport(frequency);
    logger.info(`Manual ${frequency} analytics report completed`);
  } catch (error) {
    logger.error(`Error in manual analytics report: ${error instanceof Error ? error.message : 'Unknown error'}`);
    throw error;
  }
}
