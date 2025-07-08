import { initAnalyticsReportScheduler } from './analyticsReportScheduler';
import { pinoLog as logger } from '../../config/logging/pinoConfig';

/**
 * Initialize the analytics reporting system
 * This function should be called when the server starts
 */
export function initAnalyticsSystem(): void {
  try {
    // Start the scheduler for daily, weekly, and monthly reports
    initAnalyticsReportScheduler();
    logger.info('Analytics reporting system initialized successfully');
  } catch (error) {
    logger.error(`Failed to initialize analytics system: ${error instanceof Error ? error.message : 'Unknown error'}`);
    // We don't want to crash the server if analytics fails to initialize
    // Just log the error and continue
  }
}

/**
 * Export all analytics services
 */
export * from './analyticsReportService';
export * from './analyticsReportScheduler';
