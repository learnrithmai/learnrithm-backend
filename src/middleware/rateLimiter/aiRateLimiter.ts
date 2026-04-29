/**
 * AI Rate Limiter Middleware
 *
 * Per-user rate limiting for AI endpoints based on subscription plan.
 *   - free:    20 AI calls / hour
 *   - premium: 100 AI calls / hour  (any non-free plan)
 *
 * Uses rate-limiter-flexible with in-memory storage (same as the global rate limiter).
 * Keyed by userId, not IP — so limits follow the authenticated user.
 */

import { RateLimiterMemory, RateLimiterRes } from "rate-limiter-flexible";
import { Request, Response, NextFunction } from "express";
import logger from "../../utils/chalkLogger";

// ---------------------------------------------------------------------------
// Tier configuration
// ---------------------------------------------------------------------------

// Development mode: much more permissive limits for testing
const isDevelopment = process.env.NODE_ENV === 'development';

const TIERS = {
  free: {
    points: isDevelopment ? 1000 : 20, // 1000 calls per hour in dev, 20 in prod
    duration: 3600
  },
  premium: {
    points: isDevelopment ? 2000 : 100, // 2000 calls per hour in dev, 100 in prod
    duration: 3600
  }
} as const;

// Separate limiters per tier to avoid key collisions
const freeLimiter = new RateLimiterMemory({
  keyPrefix: "ai_free",
  points: TIERS.free.points,
  duration: TIERS.free.duration,
});

const premiumLimiter = new RateLimiterMemory({
  keyPrefix: "ai_premium",
  points: TIERS.premium.points,
  duration: TIERS.premium.duration,
});

// ---------------------------------------------------------------------------
// Helper: determine if user has a premium plan
// ---------------------------------------------------------------------------

function isPremiumPlan(plan: string | null | undefined): boolean {
  if (!plan) return false;
  return plan !== "free";
}

// ---------------------------------------------------------------------------
// Middleware
// ---------------------------------------------------------------------------

export const aiRateLimiter = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    // req.user is set by frontendSessionAuth (or passport auth)
    const user = req.user as
      | { id?: string; plan?: string | null }
      | undefined;

    if (!user?.id) {
      // Should never happen — auth middleware runs first
      res.status(401).json({ error: "Authentication required for AI endpoints" });
      return;
    }

    const premium = isPremiumPlan(user.plan);
    const limiter = premium ? premiumLimiter : freeLimiter;
    const tier = premium ? TIERS.premium : TIERS.free;

    const rateLimiterRes = await limiter.consume(user.id);

    // Set standard rate-limit headers
    res.setHeader("X-RateLimit-Limit", tier.points);
    res.setHeader("X-RateLimit-Remaining", rateLimiterRes.remainingPoints);
    res.setHeader(
      "X-RateLimit-Reset",
      new Date(Date.now() + rateLimiterRes.msBeforeNext).toISOString(),
    );

    next();
  } catch (error) {
    if (error instanceof Error) {
      logger.error("AIRateLimiter", error.message);
      res.status(500).json({ error: "Internal Server Error" });
      return;
    }

    // RateLimiterRes thrown when limit exceeded
    const rlRes = error as RateLimiterRes;
    const retryAfterSec = Math.ceil(rlRes.msBeforeNext / 1000);

    res.setHeader("Retry-After", retryAfterSec);
    res.setHeader("X-RateLimit-Limit", rlRes.consumedPoints + rlRes.remainingPoints);
    res.setHeader("X-RateLimit-Remaining", 0);
    res.setHeader(
      "X-RateLimit-Reset",
      new Date(Date.now() + rlRes.msBeforeNext).toISOString(),
    );

    const user = req.user as { id?: string } | undefined;
    logger.warning(
      "AIRateLimiter",
      `User ${user?.id?.substring(0, 8)}... exceeded AI rate limit. Retry after ${retryAfterSec}s`,
    );

    res.status(429).json({
      error: "AI rate limit exceeded",
      retryAfter: retryAfterSec,
      message: `You have exceeded your AI usage limit. Please try again in ${retryAfterSec} seconds.`,
    });
  }
};
