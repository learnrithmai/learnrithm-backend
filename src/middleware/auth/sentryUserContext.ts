// src/middleware/auth/sentryUserContext.ts
import { Request, Response, NextFunction } from 'express';
import * as Sentry from '@sentry/node';

// Local implementations for Sentry user context tracking
const identifyUser = (user: { id?: string; email?: string; name?: string;[key: string]: any }) => {
  Sentry.setUser({
    id: user.id,
    email: user.email,
    username: user.name || user.email,
  });
};

const setRequestContext = (context: Record<string, any>) => {
  Sentry.setContext('request_context', context);
};

const trackAuthEvent = (event: string, userId?: string, metadata?: Record<string, any>) => {
  Sentry.addBreadcrumb({
    category: 'auth',
    message: `Auth event: ${event}`,
    level: 'info',
    data: { event, userId, ...metadata },
  });
};

const clearUser = () => {
  Sentry.setUser(null);
};

/**
 * Middleware to add Sentry user context from authenticated requests
 * This should be placed after authentication middleware
 */
export const sentryUserContextMiddleware = (req: Request, res: Response, next: NextFunction) => {
  try {
    // Check if user is attached by authentication middleware
    if (req.user && typeof req.user === 'object') {
      const user = req.user as any;

      // Identify user to Sentry
      identifyUser({
        id: user.id || user._id || user.sub,
        email: user.email,
        name: user.name,
        subscriptionStatus: user.isPro ? 'pro' : 'free',
        subscriptionSource: user.subscriptionSource,
        role: user.role,
        authenticationMethod: user.authMethod || 'jwt',
      });

      // Set request context
      setRequestContext({
        requestId: (req as any).id || res.getHeader('x-request-id')?.toString(),
        userId: user.id || user._id || user.sub,
        userAgent: req.get('user-agent'),
        ip: req.ip,
        path: req.path,
        method: req.method,
      });

      // Add user info to Sentry scope
      Sentry.setUser({
        id: user.id || user._id || user.sub,
        email: user.email,
        username: user.name || user.email,
      });
    }
  } catch (error) {
    console.error('[Sentry] Error in user context middleware:', error);
    // Don't block requests if Sentry context fails
  }

  next();
};

/**
 * Middleware to track authentication events
 * This should be used in login/signup/logout routes
 */
export const trackAuthEvents = () => {
  return (req: Request, res: Response, next: NextFunction) => {
    const originalSend = res.send;

    // Override res.send to intercept responses
    res.send = function (data: any) {
      const userId = (req.user as any)?.id || (req.body?.user?.id);

      // Track successful auth events based on route
      if (res.statusCode === 200 || res.statusCode === 201) {
        if (req.path.includes('/login') || req.path.includes('/signin')) {
          trackAuthEvent('login', userId, {
            ip: req.ip,
            user_agent: req.get('user-agent'),
          });
        } else if (req.path.includes('/signup') || req.path.includes('/register')) {
          trackAuthEvent('signup', userId, {
            ip: req.ip,
            user_agent: req.get('user-agent'),
          });
        } else if (req.path.includes('/logout')) {
          trackAuthEvent('logout', userId);
          clearUser(); // Clear Sentry user context on logout
        }
      } else if (res.statusCode >= 400) {
        // Track failed authentication
        if (req.path.includes('/login') || req.path.includes('/signin') || req.path.includes('/auth')) {
          trackAuthEvent('auth_failed', undefined, {
            ip: req.ip,
            path: req.path,
            status_code: res.statusCode,
          });
        }
      }

      // Call original send
      return originalSend.call(this, data);
    };

    next();
  };
};

/**
 * Middleware to add request-level context to Sentry
 * This should be placed early in the middleware pipeline
 */
export const sentryRequestContext = (req: Request, res: Response, next: NextFunction) => {
  try {
    // Add request context to Sentry scope
    Sentry.setContext('http_request', {
      method: req.method,
      url: req.url,
      path: req.path,
      query: JSON.stringify(req.query).substring(0, 1000), // Limit size
      headers: {
        'user-agent': req.get('user-agent'),
        'content-type': req.get('content-type'),
        'accept': req.get('accept'),
        'accept-language': req.get('accept-language'),
      },
      ip: req.ip,
      timestamp: new Date().toISOString(),
    });

    // Add breadcrumb for HTTP request
    Sentry.addBreadcrumb({
      category: 'http',
      message: `${req.method} ${req.path}`,
      level: 'info',
      data: {
        method: req.method,
        path: req.path,
        ip: req.ip,
      },
    });
  } catch (error) {
    console.error('[Sentry] Error in request context middleware:', error);
    // Don't block requests if Sentry context fails
  }

  next();
};

/**
 * Error tracking middleware
 * Captures errors with user and request context
 */
/**
 * Best-effort serialization for Sentry context. Returns undefined rather than
 * throwing: `JSON.stringify(undefined)` yields the value `undefined` (not a
 * string), and circular structures throw outright. Either case used to blow up
 * this middleware and swallow the error we were trying to report.
 */
const safeStringify = (value: unknown, maxLength = 1000): string | undefined => {
  if (value === undefined || value === null) return undefined;
  try {
    const serialized = JSON.stringify(value);
    return typeof serialized === 'string' ? serialized.slice(0, maxLength) : undefined;
  } catch {
    return '[unserializable]';
  }
};

export const sentryErrorTracker = (error: Error, req: Request, res: Response, next: NextFunction) => {
  try {
    // Capture exception with additional context
    Sentry.captureException(error, {
      tags: {
        error_type: error?.constructor?.name ?? typeof error,
        route: req.path,
        method: req.method,
      },
      extra: {
        user_id: (req.user as any)?.id,
        request_id: (req as any).id,
        error_message: error?.message,
        stack_trace: error?.stack,
      },
      contexts: {
        request: {
          method: req.method,
          path: req.path,
          query: safeStringify(req.query),
          body: safeStringify(req.body),
        },
        user: req.user ? {
          id: (req.user as any).id,
          email: (req.user as any).email,
        } : undefined,
      },
    });
  } catch (sentryError) {
    console.error('[Sentry] Error capturing exception:', sentryError);
  }

  // Pass error to next error handler
  next(error);
};

/**
 * Performance tracking for responses
 * Adds response time data to Sentry transactions
 */
export const sentryPerformanceTracker = (req: Request, res: Response, next: NextFunction) => {
  const startTime = Date.now();

  // Override res.end to track response time
  const originalEnd = res.end;
  res.end = function (...args: any[]) {
    const duration = Date.now() - startTime;

    try {
      // Add performance data to current span
      const span = Sentry.getActiveSpan();
      if (span) {
        span.setAttribute('response_time_ms', duration);
        span.setAttribute('status_code', res.statusCode);

        // Log slow requests
        if (duration > 3000) { // 3 seconds
          Sentry.addBreadcrumb({
            category: 'performance',
            message: `Slow request: ${req.method} ${req.path} (${duration}ms)`,
            level: 'warning',
            data: {
              method: req.method,
              path: req.path,
              duration_ms: duration,
              status_code: res.statusCode,
            },
          });
        }
      }
    } catch (error) {
      console.error('[Sentry] Error tracking performance:', error);
    }

    // Call original end
    return originalEnd.apply(this, args as any);
  };

  next();
};
