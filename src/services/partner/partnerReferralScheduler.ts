import { CronJob } from 'cron';
import { generatePartnerReferralReports, ReportFrequency } from './partnerReferralService';
import { pinoLog as logger } from '../../config/logging/pinoConfig';
import { ENV } from '../../validations/envSchema';

// Cron expressions:
// Daily report: Run every day at 18:00 (6 PM)
const DAILY_CRON = '0 18 * * *';

// Weekly report: Run every Monday at 9:00 AM
const WEEKLY_CRON = '0 9 * * 1';

// Monthly report: Run on the 1st of each month at 10:00 AM
const MONTHLY_CRON = '0 10 1 * *';

// Yearly report: Run on January 1st at 11:00 AM
const YEARLY_CRON = '0 11 1 1 *';

/**
 * Initialize partner referral report scheduler
 */
export function initPartnerReferralScheduler(): void {
  try {
    // Skip scheduling if in development or test environment
    if (ENV.NODE_ENV !== 'production') {
      logger.info('Skipping partner referral report scheduler in non-production environment');
      return;
    }

    // Schedule daily reports
    new CronJob(
      DAILY_CRON,
      () => {
        logger.info('Running daily partner referral report job');
        generatePartnerReferralReports(ReportFrequency.daily)
          .catch(err => logger.error(`Error in daily partner referral report job: ${err.message}`));
      },
      null,
      true,
      'UTC',
      null,
      true // Run on init
    );

    // Schedule weekly reports
    new CronJob(
      WEEKLY_CRON,
      () => {
        logger.info('Running weekly partner referral report job');
        generatePartnerReferralReports(ReportFrequency.weekly)
          .catch(err => logger.error(`Error in weekly partner referral report job: ${err.message}`));
      },
      null,
      true,
      'UTC'
    );

    // Schedule monthly reports
    new CronJob(
      MONTHLY_CRON,
      () => {
        logger.info('Running monthly partner referral report job');
        generatePartnerReferralReports(ReportFrequency.monthly)
          .catch(err => logger.error(`Error in monthly partner referral report job: ${err.message}`));
      },
      null,
      true,
      'UTC'
    );

    // Schedule yearly reports
    new CronJob(
      YEARLY_CRON,
      () => {
        logger.info('Running yearly partner referral report job');
        generatePartnerReferralReports(ReportFrequency.yearly)
          .catch(err => logger.error(`Error in yearly partner referral report job: ${err.message}`));
      },
      null,
      true,
      'UTC'
    );

    logger.info('Partner referral report scheduler initialized successfully');
  } catch (error) {
    logger.error(`Failed to initialize partner referral report scheduler: ${error instanceof Error ? error.message : 'Unknown error'}`);
    throw error;
  }
}

/**
 * Run partner referral report manually for testing
 */
export async function runManualPartnerReport(frequency: ReportFrequency): Promise<void> {
  try {
    logger.info(`Running manual ${frequency} partner referral report`);
    await generatePartnerReferralReports(frequency);
    logger.info(`Manual ${frequency} partner referral report completed`);
  } catch (error) {
    logger.error(`Error in manual partner referral report: ${error instanceof Error ? error.message : 'Unknown error'}`);
    throw error;
  }
}
