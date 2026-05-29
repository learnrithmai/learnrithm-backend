/**
 * Ad Tracking Services - Main Export
 *
 * Centralizes all ad platform conversion tracking services.
 * Export unified dispatcher and individual platform services.
 */

// Individual platform services
export * from './metaCapiService';
export * from './tiktokEventsService';
export * from './xAdsService';

// Unified dispatcher (recommended for most use cases)
export * from './unifiedEventDispatcher';