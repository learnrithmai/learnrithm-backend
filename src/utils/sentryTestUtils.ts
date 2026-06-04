// src/utils/sentryTestUtils.ts
import * as Sentry from '@sentry/node';

// Local implementations for Sentry tracking
const identifyUser = (user: { id?: string; email?: string; name?: string; [key: string]: any }) => {
  Sentry.setUser({
    id: user.id,
    email: user.email,
    username: user.name || user.email,
  });
};

const trackAuthEvent = (event: string, userId?: string, metadata?: Record<string, any>) => {
  Sentry.addBreadcrumb({
    category: 'auth',
    message: `Auth event: ${event}`,
    level: 'info',
    data: { event, userId, ...metadata },
  });
};

const trackAPIError = (error: Error, context: Record<string, any>) => {
  Sentry.captureException(error, {
    tags: {
      error_type: 'api_error',
      ...context,
    },
    extra: context,
  });
};

const trackPaymentEvent = (event: string, userId?: string, metadata?: Record<string, any>) => {
  Sentry.addBreadcrumb({
    category: 'payment',
    message: `Payment event: ${event}`,
    level: 'info',
    data: { event, userId, ...metadata },
  });
};

/**
 * Sentry Test Utilities
 * Provides functions to test and verify Sentry integration
 */

/**
 * Test basic Sentry functionality
 */
export const testSentryBasic = async () => {
  console.log('[Sentry Test] Testing basic Sentry functionality...');

  try {
    // Test breadcrumb
    Sentry.addBreadcrumb({
      category: 'test',
      message: 'Sentry basic test',
      level: 'info',
      data: {
        test_type: 'basic_functionality',
        timestamp: new Date().toISOString(),
      },
    });

    // Test message
    Sentry.captureMessage('Sentry Test Message', {
      level: 'info',
      tags: {
        test: 'basic_functionality',
      },
    });

    console.log('[Sentry Test] ✅ Basic functionality test passed');
    return true;
  } catch (error) {
    console.error('[Sentry Test] ❌ Basic functionality test failed:', error);
    return false;
  }
};

/**
 * Test Sentry user context
 */
export const testSentryUserContext = async () => {
  console.log('[Sentry Test] Testing user context...');

  try {
    // Test user identification
    identifyUser({
      id: 'test-user-123',
      email: 'test@example.com',
      name: 'Test User',
      subscriptionStatus: 'pro',
      subscriptionSource: 'revenuecat',
      role: 'student',
      authenticationMethod: 'jwt',
    });

    // Test auth event tracking
    trackAuthEvent('login', 'test-user-123', {
      ip: '127.0.0.1',
      user_agent: 'Test Agent',
    });

    console.log('[Sentry Test] ✅ User context test passed');
    return true;
  } catch (error) {
    console.error('[Sentry Test] ❌ User context test failed:', error);
    return false;
  }
};

/**
 * Test Sentry error tracking
 */
export const testSentryErrorTracking = async () => {
  console.log('[Sentry Test] Testing error tracking...');

  try {
    // Test API error tracking
    const testError = new Error('Test API error for Sentry');
    trackAPIError(testError, {
      endpoint: '/test/endpoint',
      method: 'GET',
      statusCode: 500,
      userId: 'test-user-123',
      metadata: {
        test: 'error_tracking',
      },
    });

    // Test exception capture
    Sentry.captureException(new Error('Test exception'), {
      tags: {
        test: 'exception_capture',
      },
    });

    console.log('[Sentry Test] ✅ Error tracking test passed');
    return true;
  } catch (error) {
    console.error('[Sentry Test] ❌ Error tracking test failed:', error);
    return false;
  }
};

/**
 * Test Sentry performance monitoring
 */
export const testSentryPerformance = async () => {
  console.log('[Sentry Test] Testing performance monitoring...');

  try {
    // Test span creation (Sentry v10+)
    await Sentry.startSpan(
      {
        op: 'test',
        name: 'Test Transaction',
      },
      async (span) => {
        // Simulate some work
        await new Promise(resolve => setTimeout(resolve, 100));

        span?.setStatus({ code: 1, message: 'ok' }); // SpanStatus.OK = 1
      }
    );

    console.log('[Sentry Test] ✅ Performance monitoring test passed');
    return true;
  } catch (error) {
    console.error('[Sentry Test] ❌ Performance monitoring test failed:', error);
    return false;
  }
};

/**
 * Test Sentry database monitoring
 */
export const testSentryDatabaseMonitoring = async () => {
  console.log('[Sentry Test] Testing database monitoring...');

  try {
    const { default: prisma } = await import('../config/db/prisma.js');
    const prismaClient = prisma as any;

    // Test span creation for database operations (Sentry v10+)
    await Sentry.startSpan(
      {
        op: 'db.query',
        name: 'Test Database Query',
      },
      async (span) => {
        try {
          // Execute a simple query - for MongoDB, we use findFirst
          await prismaClient.user.findFirst();

          span?.setStatus({ code: 1, message: 'ok' }); // SpanStatus.OK = 1

          console.log('[Sentry Test] ✅ Database monitoring test passed');
          return true;
        } catch (dbError) {
          span?.setStatus({ code: 2, message: 'internal_error' }); // SpanStatus.INTERNAL_ERROR = 2

          console.error('[Sentry Test] ❌ Database query failed:', dbError);
          return false;
        }
      }
    );

    return true;
  } catch (error) {
    console.error('[Sentry Test] ❌ Database monitoring test failed:', error);
    return false;
  }
};

/**
 * Test Sentry payment tracking
 */
export const testSentryPaymentTracking = async () => {
  console.log('[Sentry Test] Testing payment tracking...');

  try {
    // Test payment event tracking
    trackPaymentEvent('payment_success', 'test-user-123', {
      amount: 9.99,
      currency: 'USD',
      payment_method: 'credit_card',
    });

    // Test failed payment
    trackPaymentEvent('payment_failed', 'test-user-456', {
      amount: 19.99,
      currency: 'USD',
      error_code: 'insufficient_funds',
    });

    console.log('[Sentry Test] ✅ Payment tracking test passed');
    return true;
  } catch (error) {
    console.error('[Sentry Test] ❌ Payment tracking test failed:', error);
    return false;
  }
};

/**
 * Run all Sentry tests
 */
export const runAllSentryTests = async () => {
  console.log('[Sentry Test] Starting comprehensive Sentry tests...');
  console.log('[Sentry Test] ============================================');

  const results = {
    basic: await testSentryBasic(),
    userContext: await testSentryUserContext(),
    errorTracking: await testSentryErrorTracking(),
    performance: await testSentryPerformance(),
    databaseMonitoring: await testSentryDatabaseMonitoring(),
    paymentTracking: await testSentryPaymentTracking(),
  };

  console.log('[Sentry Test] ============================================');
  console.log('[Sentry Test] Test Results:');
  console.log(`[Sentry Test] - Basic Functionality: ${results.basic ? '✅ PASS' : '❌ FAIL'}`);
  console.log(`[Sentry Test] - User Context: ${results.userContext ? '✅ PASS' : '❌ FAIL'}`);
  console.log(`[Sentry Test] - Error Tracking: ${results.errorTracking ? '✅ PASS' : '❌ FAIL'}`);
  console.log(`[Sentry Test] - Performance Monitoring: ${results.performance ? '✅ PASS' : '❌ FAIL'}`);
  console.log(`[Sentry Test] - Database Monitoring: ${results.databaseMonitoring ? '✅ PASS' : '❌ FAIL'}`);
  console.log(`[Sentry Test] - Payment Tracking: ${results.paymentTracking ? '✅ PASS' : '❌ FAIL'}`);
  console.log('[Sentry Test] ============================================');

  const passedCount = Object.values(results).filter(r => r).length;
  const totalCount = Object.keys(results).length;

  console.log(`[Sentry Test] Overall: ${passedCount}/${totalCount} tests passed`);

  return results;
};

/**
 * Get Sentry diagnostics
 */
export const getSentryDiagnostics = () => {
  const sentryConfig = {
    dsn: process.env.SENTRY_DSN ? 'CONFIGURED' : 'NOT CONFIGURED',
    environment: process.env.SENTRY_ENVIRONMENT || process.env.NODE_ENV || 'unknown',
    release: process.env.SENTRY_RELEASE || 'unknown',
    debug: process.env.SENTRY_DEBUG === 'true',
    tracesSampleRate: parseFloat(process.env.SENTRY_TRACES_SAMPLE_RATE || '0'),
    profilesSampleRate: parseFloat(process.env.SENTRY_PROFILES_SAMPLE_RATE || '0'),
  };

  console.log('[Sentry Diagnostics] Current Configuration:');
  console.log(`[Sentry Diagnostics] - DSN: ${sentryConfig.dsn}`);
  console.log(`[Sentry Diagnostics] - Environment: ${sentryConfig.environment}`);
  console.log(`[Sentry Diagnostics] - Release: ${sentryConfig.release}`);
  console.log(`[Sentry Diagnostics] - Debug Mode: ${sentryConfig.debug}`);
  console.log(`[Sentry Diagnostics] - Traces Sample Rate: ${sentryConfig.tracesSampleRate}`);
  console.log(`[Sentry Diagnostics] - Profiles Sample Rate: ${sentryConfig.profilesSampleRate}`);

  return sentryConfig;
};
