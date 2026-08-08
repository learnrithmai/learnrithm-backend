// src/routes/api/v2/health/sentry.ts
import { Router, Request, Response } from 'express';
import * as Sentry from '@sentry/node';
import { runAllSentryTests, getSentryDiagnostics } from '../../../../utils/sentryTestUtils';
import { getJobHealthStatus } from '../../../../utils/schedulerMonitoring';
import prisma from '../../../../config/db/prisma';

const router = Router();

/**
 * GET /api/v2/health/sentry
 * Get Sentry integration status and diagnostics
 */
router.get('/sentry', (req: Request, res: Response) => {
  try {
    const diagnostics = getSentryDiagnostics();

    res.json({
      status: 'ok',
      sentry: {
        configured: diagnostics.dsn === 'CONFIGURED',
        environment: diagnostics.environment,
        release: diagnostics.release,
        debug_mode: diagnostics.debug,
        performance_monitoring: diagnostics.tracesSampleRate > 0,
        profiling: diagnostics.profilesSampleRate > 0,
      },
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    res.status(500).json({
      status: 'error',
      error: error instanceof Error ? error.message : String(error),
    });
  }
});

/**
 * GET /api/v2/health/sentry/test
 * Run comprehensive Sentry integration tests
 */
router.get('/sentry/test', async (req: Request, res: Response) => {
  try {
    const testResults = await runAllSentryTests();

    const passedCount = Object.values(testResults).filter(r => r).length;
    const totalCount = Object.keys(testResults).length;
    const allPassed = passedCount === totalCount;

    res.json({
      status: allPassed ? 'pass' : 'partial',
      tests: testResults,
      summary: {
        total: totalCount,
        passed: passedCount,
        failed: totalCount - passedCount,
        success_rate: `${((passedCount / totalCount) * 100).toFixed(1)}%`,
      },
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    res.status(500).json({
      status: 'error',
      error: error instanceof Error ? error.message : String(error),
    });
  }
});

/**
 * GET /api/v2/health/sentry/error
 * Test Sentry error capture (generates a test error)
 */
router.get('/sentry/error', (req: Request, res: Response) => {
  try {
    // Capture a test error
    Sentry.captureException(new Error('Test error from Sentry health check endpoint'), {
      tags: {
        health_check: 'error_test',
        triggered_by: 'api_endpoint',
      },
      extra: {
        timestamp: new Date().toISOString(),
        endpoint: '/health/sentry/error',
      },
    });

    res.json({
      status: 'ok',
      message: 'Test error sent to Sentry',
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    res.status(500).json({
      status: 'error',
      error: error instanceof Error ? error.message : String(error),
    });
  }
});

/**
 * GET /api/v2/health/sentry/transaction
 * Test Sentry performance monitoring (creates a test transaction)
 */
router.get('/sentry/transaction', async (req: Request, res: Response) => {
  try {
    await Sentry.startSpan(
      {
        op: 'health_check',
        name: 'Test Transaction from Health Check',
      },
      async (span) => {
        // Simulate some work
        await new Promise(resolve => setTimeout(resolve, 100));

        span?.setStatus({ code: 1, message: 'ok' });
        span?.setAttribute('test_endpoint', true);
      }
    );

    res.json({
      status: 'ok',
      message: 'Test transaction sent to Sentry',
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    res.status(500).json({
      status: 'error',
      error: error instanceof Error ? error.message : String(error),
    });
  }
});

/**
 * GET /api/v2/health/sentry/jobs
 * Get background job health status
 */
router.get('/sentry/jobs', (req: Request, res: Response) => {
  try {
    const jobHealth = getJobHealthStatus();

    res.json({
      status: 'ok',
      jobs: jobHealth,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    res.status(500).json({
      status: 'error',
      error: error instanceof Error ? error.message : String(error),
    });
  }
});

/**
 * GET /api/v2/health/sentry/database
 * Test database connection with Sentry monitoring
 */
router.get('/sentry/database', async (req: Request, res: Response) => {
  try {
    await Sentry.startSpan(
      {
        op: 'db.health_check',
        name: 'Database Health Check',
      },
      async (span) => {
        try {
          await (prisma as any).$queryRaw`SELECT 1 as health_check`;
          span?.setStatus({ code: 1, message: 'ok' });

          res.json({
            status: 'ok',
            database: 'connected',
            message: 'Database connection test successful',
            timestamp: new Date().toISOString(),
          });
        } catch (dbError) {
          span?.setStatus({ code: 2, message: 'internal_error' });

          // Capture database error
          Sentry.captureException(dbError, {
            tags: {
              health_check: 'database',
            },
          });

          res.status(500).json({
            status: 'error',
            database: 'disconnected',
            error: dbError instanceof Error ? dbError.message : String(dbError),
            timestamp: new Date().toISOString(),
          });
        }
      }
    );
  } catch (error) {
    res.status(500).json({
      status: 'error',
      error: error instanceof Error ? error.message : String(error),
    });
  }
});

/**
 * GET /api/v2/health/sentry/user
 * Test Sentry user identification
 */
router.get('/sentry/user', (req: Request, res: Response) => {
  try {
    const testUserId = 'sentry-test-user-' + Date.now();

    // Identify a test user
    Sentry.setUser({
      id: testUserId,
      email: 'sentry-test@example.com',
      username: 'Sentry Test User',
    });

    // Add breadcrumb
    Sentry.addBreadcrumb({
      category: 'test',
      message: `User identification test for ${testUserId}`,
      level: 'info',
      data: {
        test_user: true,
        timestamp: new Date().toISOString(),
      },
    });

    // Capture test message
    Sentry.captureMessage('User identification test successful', {
      level: 'info',
      tags: {
        test: 'user_identification',
        user_id: testUserId,
      },
    });

    // Clear user after test
    Sentry.setUser(null);

    res.json({
      status: 'ok',
      message: 'User identification test successful',
      test_user_id: testUserId,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    res.status(500).json({
      status: 'error',
      error: error instanceof Error ? error.message : String(error),
    });
  }
});

export default router;
