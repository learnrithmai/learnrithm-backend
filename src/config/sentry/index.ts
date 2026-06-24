// src/config/sentry/index.ts
import * as Sentry from "@sentry/node";
import { expressIntegration, expressErrorHandler } from "@sentry/node";
import { nodeProfilingIntegration } from "@sentry/profiling-node";

// Get configuration from environment
const SENTRY_DSN = process.env.SENTRY_DSN;
const SENTRY_ENVIRONMENT = process.env.SENTRY_ENVIRONMENT || process.env.NODE_ENV || 'development';
const SENTRY_RELEASE = process.env.SENTRY_RELEASE || '1.0.0';
// Disable debug mode to reduce console noise - only enable if explicitly needed
const SENTRY_DEBUG = process.env.SENTRY_DEBUG === 'true' && process.env.NODE_ENV === 'production';

// Sample rates (100% for pre-launch, adjust for production scale)
const TRACES_SAMPLE_RATE = parseFloat(process.env.SENTRY_TRACES_SAMPLE_RATE || '1.0');
const PROFILES_SAMPLE_RATE = parseFloat(process.env.SENTRY_PROFILES_SAMPLE_RATE || '1.0');

/**
 * Initialize Sentry for Node.js/Express
 * Call this as early as possible in server.ts
 */
export const initializeSentry = (): void => {
  if (!SENTRY_DSN) {
    console.warn('[Sentry] No DSN provided, Sentry will not be initialized');
    return;
  }

  // Completely disable Sentry in development environment to eliminate debug logs
  if (SENTRY_ENVIRONMENT === 'development') {
    console.log('[Sentry] Disabled in development environment');
    return;
  }

  Sentry.init({
    dsn: SENTRY_DSN,
    environment: SENTRY_ENVIRONMENT,
    release: SENTRY_RELEASE,
    debug: SENTRY_DEBUG,

    // Performance Monitoring - disabled in development
    tracesSampleRate: SENTRY_ENVIRONMENT === 'development' ? 0 : TRACES_SAMPLE_RATE,

    // Profiling - disabled in development
    profilesSampleRate: SENTRY_ENVIRONMENT === 'development' ? 0 : PROFILES_SAMPLE_RATE,

    // Integrations
    integrations: [
      nodeProfilingIntegration(),
      expressIntegration(),
    ],

    // Request data sanitization
    beforeSend: (event) => {
      // Remove sensitive data from request headers
      if (event.request?.headers) {
        delete event.request.headers['authorization'];
        delete event.request.headers['cookie'];
        delete event.request.headers['x-api-key'];
      }

      // Remove sensitive data from request body
      if (event.request?.data) {
        // Remove password fields
        if (typeof event.request.data === 'object') {
          const sanitizedData = { ...event.request.data };
          delete (sanitizedData as any).password;
          delete (sanitizedData as any).currentPassword;
          delete (sanitizedData as any).newPassword;
          event.request.data = sanitizedData;
        }
      }

      // Log in development for verification
      if (SENTRY_ENVIRONMENT === 'development' && event.exception) {
        console.log('[Sentry] Sending event to Sentry:', event.exception?.values?.[0]?.type);
      }

      return event;
    },

    // Breadcrumb filtering
    beforeBreadcrumb: (breadcrumb) => {
      // Filter health check breadcrumbs to reduce noise
      if (breadcrumb.category === 'http' && breadcrumb.data?.url?.includes('/health')) {
        return null;
      }

      // Filter static asset requests
      if (breadcrumb.category === 'http' && breadcrumb.data?.url?.includes('/static')) {
        return null;
      }

      return breadcrumb;
    },

    // Initial scope with system context
    initialScope: {
      tags: {
        framework: 'express',
        runtime: 'nodejs',
        'node.version': process.version,
        platform: process.platform,
        arch: process.arch,
      },
      extra: {
        'process.id': process.pid,
        'process.title': process.title,
      },
    },

    // Attach stacktrace to messages
    attachStacktrace: true,
  });

  // Only log initialization in production
  if (SENTRY_ENVIRONMENT === 'production') {
    console.log('[Sentry] Initialized successfully');
    console.log('[Sentry] Environment:', SENTRY_ENVIRONMENT);
    console.log('[Sentry] Release:', SENTRY_RELEASE);
    console.log('[Sentry] Traces Sample Rate:', TRACES_SAMPLE_RATE);
    console.log('[Sentry] Profiles Sample Rate:', PROFILES_SAMPLE_RATE);
  }
};

/**
 * Get current Sentry configuration
 */
export const getSentryConfig = () => ({
  dsn: SENTRY_DSN,
  environment: SENTRY_ENVIRONMENT,
  release: SENTRY_RELEASE,
  tracesSampleRate: TRACES_SAMPLE_RATE,
  profilesSampleRate: PROFILES_SAMPLE_RATE,
});

/**
 * Create Express error handler for Sentry
 * This should be used BEFORE the global error handler
 */
export const createSentryErrorHandler = () => {
  return expressErrorHandler();
};

/**
 * Create Express request handler for Sentry
 * In @sentry/node v10, the expressIntegration() handles request tracking automatically.
 * No separate request handler middleware is needed - just use expressIntegration() in Sentry.init()
 */
export const createSentryRequestHandler = () => {
  // This is kept for API compatibility but does nothing in v10
  // expressIntegration() in the integrations array handles all request tracking
  return (req: any, res: any, next: any) => next();
};

/**
 * Create Express tracing handler for Sentry
 * This should be used to track performance
 */
export const createSentryTracingHandler = () => {
  return expressIntegration();
};