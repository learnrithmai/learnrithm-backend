import { initPartnerReferralScheduler } from './partnerReferralScheduler';
import logger from '../../utils/chalkLogger';

/**
 * Initialize the partner services
 * This function should be called when the server starts
 */
export function initPartnerServices(): void {
  try {
    // Start the scheduler for partner referral reports
    initPartnerReferralScheduler();
    logger.service('Partner Services', 'Initialized successfully ✓');
  } catch (error) {
    logger.error('Partner Services', error instanceof Error ? error.message : 'Failed to initialize partner services');
    // We don't want to crash the server if partner services fail to initialize
    // Just log the error and continue
  }
}

// Export types and enums
export * from './partnerReferralService';
// Note: initPartnerReferralScheduler is imported and used directly above
