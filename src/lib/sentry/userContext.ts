// src/lib/sentry/userContext.ts
import * as Sentry from '@sentry/node';

/**
 * Backend User Context for Sentry
 * Provides user identification and context tracking for backend operations
 */

export interface BackendUser {
  id: string;
  email?: string;
  name?: string;
  subscriptionStatus?: 'free' | 'pro' | 'premium';
  subscriptionSource?: 'revenuecat' | 'polar' | 'paystack' | 'none';
  role?: string;
  authenticationMethod?: 'jwt' | 'session' | 'oauth';
}

/**
 * Identify user to Sentry for backend operations
 * Call this when a user successfully authenticates or is identified in a request
 */
export const identifyUser = (user: BackendUser): void => {
  try {
    Sentry.setUser({
      id: user.id,
      email: user.email,
      username: user.name || user.email,
      // Additional context
      segment: user.subscriptionStatus || 'free',
    });

    // Set subscription context
    Sentry.setContext('user_subscription', {
      subscription_status: user.subscriptionStatus || 'free',
      subscription_source: user.subscriptionSource || 'none',
      role: user.role,
      auth_method: user.authenticationMethod,
    });

    // Add breadcrumb for user identification
    Sentry.addBreadcrumb({
      category: 'user',
      message: `User identified: ${user.email || user.id}`,
      level: 'info',
      data: {
        user_id: user.id,
        email: user.email,
        subscription_status: user.subscriptionStatus,
        subscription_source: user.subscriptionSource,
        auth_method: user.authenticationMethod,
        timestamp: new Date().toISOString(),
      },
    });

    console.log('[Sentry] User identified:', user.id);
  } catch (error) {
    console.error('[Sentry] Error identifying user:', error);
  }
};

/**
 * Update user subscription context
 * Call this when subscription status changes
 */
export const updateSubscriptionContext = (subscriptionData: {
  userId: string;
  isPro: boolean;
  subscriptionSource?: string;
  plan?: string;
}): void => {
  try {
    Sentry.setContext('user_subscription', {
      subscription_status: subscriptionData.isPro ? 'pro' : 'free',
      subscription_source: subscriptionData.subscriptionSource || 'none',
      plan: subscriptionData.plan,
      timestamp: new Date().toISOString(),
    });

    // Add breadcrumb for subscription change
    Sentry.addBreadcrumb({
      category: 'subscription',
      message: `Subscription ${subscriptionData.isPro ? 'upgraded to' : 'downgraded from'} PRO`,
      level: 'info',
      data: {
        user_id: subscriptionData.userId,
        is_pro: subscriptionData.isPro,
        source: subscriptionData.subscriptionSource,
        plan: subscriptionData.plan,
        timestamp: new Date().toISOString(),
      },
    });

    console.log('[Sentry] Subscription context updated for user:', subscriptionData.userId);
  } catch (error) {
    console.error('[Sentry] Error updating subscription context:', error);
  }
};

/**
 * Clear user identification (on logout)
 */
export const clearUser = (): void => {
  try {
    Sentry.setUser(null);

    // Clear subscription context
    Sentry.setContext('user_subscription', null);

    // Add breadcrumb for user logout
    Sentry.addBreadcrumb({
      category: 'user',
      message: 'User logged out',
      level: 'info',
      data: {
        timestamp: new Date().toISOString(),
      },
    });

    console.log('[Sentry] User cleared');
  } catch (error) {
    console.error('[Sentry] Error clearing user:', error);
  }
};

/**
 * Track authentication events
 */
export const trackAuthEvent = (
  event: 'login' | 'logout' | 'signup' | 'token_refresh' | 'auth_failed',
  userId?: string,
  metadata?: Record<string, any>
): void => {
  try {
    const level = event === 'auth_failed' ? 'warning' : 'info';

    Sentry.addBreadcrumb({
      category: 'auth',
      message: `Auth event: ${event}${userId ? ` for user ${userId}` : ''}`,
      level,
      data: {
        event,
        user_id: userId,
        ...metadata,
        timestamp: new Date().toISOString(),
      },
    });

    // For failed authentication, capture a separate event
    if (event === 'auth_failed') {
      Sentry.captureMessage('Authentication Failed', {
        level: 'warning',
        tags: {
          auth_event: 'failed',
        },
        extra: {
          user_id: userId,
          ...metadata,
        },
      });
    }
  } catch (error) {
    console.error('[Sentry] Error tracking auth event:', error);
  }
};

/**
 * Set request context for API calls
 * Call this in middleware to add request context to Sentry scope
 */
export const setRequestContext = (requestContext: {
  requestId?: string;
  userId?: string;
  userAgent?: string;
  ip?: string;
  path?: string;
  method?: string;
}): void => {
  try {
    Sentry.setContext('api_request', {
      request_id: requestContext.requestId,
      user_id: requestContext.userId,
      user_agent: requestContext.userAgent,
      ip: requestContext.ip,
      path: requestContext.path,
      method: requestContext.method,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    console.error('[Sentry] Error setting request context:', error);
  }
};

/**
 * Track API errors with user context
 */
export const trackAPIError = (
  error: Error,
  context: {
    endpoint?: string;
    method?: string;
    statusCode?: number;
    userId?: string;
    metadata?: Record<string, any>;
  }
): void => {
  try {
    Sentry.captureException(error, {
      tags: {
        api_error: 'true',
        endpoint: context.endpoint,
        method: context.method,
        status_code: context.statusCode?.toString(),
      },
      extra: {
        user_id: context.userId,
        ...context.metadata,
      },
      contexts: {
        api_call: {
          endpoint: context.endpoint,
          method: context.method,
          status_code: context.statusCode,
          user_id: context.userId,
        },
      },
    });
  } catch (error) {
    console.error('[Sentry] Error tracking API error:', error);
  }
};

/**
 * Track payment events
 */
export const trackPaymentEvent = (
  event: 'payment_success' | 'payment_failed' | 'subscription_created' | 'subscription_cancelled' | 'webhook_received',
  userId?: string,
  metadata?: Record<string, any>
): void => {
  try {
    const level = event.includes('failed') || event === 'subscription_cancelled' ? 'warning' : 'info';

    Sentry.addBreadcrumb({
      category: 'payment',
      message: `Payment event: ${event}${userId ? ` for user ${userId}` : ''}`,
      level,
      data: {
        event,
        user_id: userId,
        ...metadata,
        timestamp: new Date().toISOString(),
      },
    });

    // For payment failures, capture a separate event
    if (event === 'payment_failed') {
      Sentry.captureMessage('Payment Failed', {
        level: 'warning',
        tags: {
          payment_event: 'failed',
        },
        extra: {
          user_id: userId,
          ...metadata,
        },
      });
    }
  } catch (error) {
    console.error('[Sentry] Error tracking payment event:', error);
  }
};

/**
 * Track AI service usage by user
 */
export const trackAIUsage = (
  userId: string,
  service: 'openai' | 'langchain',
  operation: string,
  metadata?: {
    model?: string;
    tokensUsed?: number;
    duration?: number;
  }
): void => {
  try {
    Sentry.addBreadcrumb({
      category: 'ai_usage',
      message: `AI usage: ${service}.${operation} by user ${userId}`,
      level: 'info',
      data: {
        user_id: userId,
        service,
        operation,
        ...metadata,
        timestamp: new Date().toISOString(),
      },
    });

    // Track usage metrics
    // Note: Metrics API changed in Sentry v10 - temporarily disabled
    // TODO: Update to use the new Sentry v10 metrics API when available
    // if (metadata?.tokensUsed) {
    //   Sentry.metrics.increment('ai.tokens_per_user', metadata.tokensUsed, {
    //     attributes: {
    //       service,
    //       operation,
    //     },
    //   });
    // }
  } catch (error) {
    console.error('[Sentry] Error tracking AI usage:', error);
  }
};

/**
 * Set system context for backend operations
 */
export const setSystemContext = (systemInfo: {
  environment?: string;
  region?: string;
  version?: string;
}): void => {
  try {
    Sentry.setContext('system', {
      environment: systemInfo.environment || process.env.NODE_ENV || 'unknown',
      region: systemInfo.region,
      version: systemInfo.version,
      node_version: process.version,
      platform: process.platform,
      arch: process.arch,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    console.error('[Sentry] Error setting system context:', error);
  }
};
