import { RateLimiterMemory, RateLimiterRes } from 'rate-limiter-flexible';
import { Request, Response, NextFunction } from 'express';

// User-based rate limiter for account deletion
// CRITICAL: Uses req.user.id instead of req.ip to prevent shared IP issues
const deleteRateLimiter = new RateLimiterMemory({
  points: 3,           // 3 attempts
  duration: 3600,      // per hour (60 minutes * 60 seconds)
});

export const deleteAccountRateLimiter = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  // CRITICAL: Use authenticated user ID from middleware, not IP
  // This prevents users behind same NAT/firewall from affecting each other
  const userId = (req as Request & { user?: { id: string } }).user?.id;

  try {
    if (!userId) {
      // Should not happen if authentication middleware is working
      res.status(401).json({
        error: 'Authentication required',
        code: 'AUTH_REQUIRED',
        retryable: false
      });
      return;
    }

    // Consume rate limit using user ID as key
    await deleteRateLimiter.consume(userId);

    next();
  } catch (rejRes: unknown) {
    // Rate limit exceeded
    const rateLimitRes = rejRes as RateLimiterRes;
    const retryAfter = Math.round(rateLimitRes.msBeforeNext / 1000) || 3600;

    // Log security event
    console.warn('[DeleteRateLimiter] Rate limit exceeded', {
      userId,
      retryAfter,
      ip: req.ip
    });

    // Set standard rate limit headers
    res.setHeader('Retry-After', retryAfter.toString());
    res.setHeader('X-RateLimit-Limit', '3');
    res.setHeader('X-RateLimit-Remaining', '0');
    res.setHeader('X-RateLimit-Reset', new Date(Date.now() + rateLimitRes.msBeforeNext).toISOString());

    res.status(429).json({
      error: 'Too many deletion attempts. Please try again later.',
      code: 'RATE_LIMITED',
      retryable: true,
      retryAfter
    });
  }
};
