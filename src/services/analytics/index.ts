import { initAnalyticsReportScheduler } from './analyticsReportScheduler';
import logger from '../../utils/chalkLogger';

/**
 * Initialize the analytics reporting system
 * This function should be called when the server starts
 */
export function initAnalyticsSystem(): void {
  try {
    // Start the scheduler for daily, weekly, and monthly reports
    initAnalyticsReportScheduler();
    logger.service('Analytics System', 'Reporting system initialized successfully ✓');
  } catch (error) {
    logger.error('Analytics System', error instanceof Error ? error.message : 'Failed to initialize analytics system');
    // We don't want to crash the server if analytics fails to initialize
    // Just log the error and continue
  }
}

/**
 * Export all analytics services
 */
export * from './analyticsReportService';
export { initAnalyticsReportScheduler } from './analyticsReportScheduler';
