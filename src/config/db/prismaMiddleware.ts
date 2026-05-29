// src/config/db/prismaMiddleware.ts
import * as Sentry from '@sentry/node';
import prisma from './prisma';

/**
 * Prisma Query Performance Thresholds
 */
const QUERY_SLOW_THRESHOLD_MS = 1000; // Log queries taking longer than 1 second
const QUERY_WARNING_THRESHOLD_MS = 500; // Log queries taking longer than 500ms

/**
 * Prisma Middleware for Sentry Monitoring
 * Monitors query performance, errors, and patterns
 */
export const prismaSentryMiddleware = async () => {
  prisma.$use(async (params, next) => {
    const startTime = Date.now();
    const model = params.model;
    const action = params.action;

    // Create Sentry transaction for this query
    const transaction = Sentry.startTransaction({
      op: 'db.query',
      name: `Prisma.${model}.${action}`,
      data: {
        model,
        action,
        args: JSON.stringify(params.args).substring(0, 1000), // Limit arg size
      },
    });

    try {
      // Execute the query
      const result = await next();

      // Calculate query duration
      const duration = Date.now() - startTime;
      transaction.setData('duration_ms', duration);
      transaction.setData('result_count', Array.isArray(result) ? result.length : 1);

      // Log slow queries
      if (duration > QUERY_SLOW_THRESHOLD_MS) {
        transaction.setStatus('internal_error');
        Sentry.captureMessage(`Slow Prisma Query: ${model}.${action} took ${duration}ms`, {
          level: 'warning',
          tags: {
            model,
            action,
            duration_ms: duration,
          },
          extra: {
            args: params.args,
            duration_ms: duration,
          },
        });
      } else if (duration > QUERY_WARNING_THRESHOLD_MS) {
        transaction.setStatus('ok');
        // Add breadcrumb for warning-level queries
        Sentry.addBreadcrumb({
          category: 'prisma',
          message: `Query warning: ${model}.${action} took ${duration}ms`,
          level: 'warning',
          data: {
            model,
            action,
            duration_ms: duration,
          },
        });
      } else {
        transaction.setStatus('ok');
      }

      // Record query performance metrics
      transaction.finish();

      return result;
    } catch (error) {
      const duration = Date.now() - startTime;

      // Capture database errors
      Sentry.captureException(error, {
        tags: {
          model,
          action,
          error_type: 'database_error',
        },
        extra: {
          args: params.args,
          duration_ms: duration,
          error_message: error instanceof Error ? error.message : String(error),
        },
        contexts: {
          prisma_query: {
            model,
            action,
            args: JSON.stringify(params.args).substring(0, 1000),
            duration_ms: duration,
          },
        },
      });

      transaction.setStatus('internal_error');
      transaction.finish();

      throw error;
    }
  });
};

/**
 * Prisma Log Monitoring
 * Monitors Prisma's internal logging for issues
 */
export const setupPrismaLogMonitoring = () => {
  const originalLogger = prisma._engine.logger;

  prisma._engine.logger = {
    ...originalLogger,
    error: (message: string) => {
      // Capture Prisma engine errors
      Sentry.captureMessage(`Prisma Engine Error: ${message}`, {
        level: 'error',
        tags: {
          source: 'prisma_engine',
        },
      });

      // Call original logger
      if (originalLogger?.error) {
        originalLogger.error(message);
      }
    },
    warn: (message: string) => {
      // Capture Prisma engine warnings
      Sentry.addBreadcrumb({
        category: 'prisma_engine',
        message: `Prisma Warning: ${message}`,
        level: 'warning',
      });

      // Call original logger
      if (originalLogger?.warn) {
        originalLogger.warn(message);
      }
    },
  };
};

/**
 * Database Health Check for Sentry
 * Run periodically to monitor database connection health
 */
export const checkDatabaseHealth = async () => {
  const healthCheck = Sentry.startTransaction({
    op: 'db.health_check',
    name: 'Database Health Check',
  });

  try {
    await prisma.$queryRaw`SELECT 1`;
    healthCheck.setStatus('ok');
    healthCheck.finish();
    return true;
  } catch (error) {
    healthCheck.setStatus('internal_error');
    healthCheck.finish();

    Sentry.captureException(error, {
      tags: {
        health_check: 'database',
      },
    });
    return false;
  }
};

/**
 * Initialize Prisma monitoring
 * Call this after Prisma client is created
 */
export const initializePrismaMonitoring = async () => {
  try {
    await prismaSentryMiddleware();
    setupPrismaLogMonitoring();
    console.log('[Sentry] Prisma monitoring initialized');
  } catch (error) {
    console.error('[Sentry] Failed to initialize Prisma monitoring:', error);
  }
};
