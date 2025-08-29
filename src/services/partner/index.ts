import { initPartnerReferralScheduler } from './partnerReferralScheduler';
import { pinoLog as logger } from '../../config/logging/pinoConfig';

/**
 * Initialize the partner services
 * This function should be called when the server starts
 */
export function initPartnerServices(): void {
  try {
    // Start the scheduler for partner referral reports
    initPartnerReferralScheduler();
    logger.info('Partner services initialized successfully');
  } catch (error) {
    logger.error(`Failed to initialize partner services: ${error instanceof Error ? error.message : 'Unknown error'}`);
    // We don't want to crash the server if partner services fail to initialize
    // Just log the error and continue
  }
}

// Export types and enums
export * from './partnerReferralService';
export * from './partnerReferralScheduler';
