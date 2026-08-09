import { RateLimiterMemory, RateLimiterRes } from "rate-limiter-flexible";
import { Request, Response, NextFunction } from "express";
import logger from "../../utils/chalkLogger";
import { getClientIp } from "../../utils/clientIp";

/**
 * Light, IP-based rate limiter for the PUBLIC onboarding sample endpoint.
 *
 * Why a dedicated limiter (vs the global `rateLimiterMiddleware`):
 *  - `/onboarding-sample` is anonymous (called pre-signup) and now triggers an
 *    AI (gpt-4o-mini) + YouTube Data API call per request. Audit B-8 flags
 *    anonymous endpoints as an abuse/cost surface, so we want an isolated
 *    bucket that can't be exhausted by, or shared with, the rest of the API.
 *  - Mirrors the `deleteRateLimiter` pattern (its own RateLimiterMemory),
 *    but keyed on IP (no auth → no user id available).
 *
 * Limit: 10 requests / hour / IP (3600s). Lenient enough for legitimate
 * onboarding retries (a teen re-opening the screen a few times), tight enough
 * to bound the cost/abuse surface of an unauthenticated AI-backed endpoint.
 */
const onboardingRateLimiter = new RateLimiterMemory({
  points: 10,
  duration: 3600,
});

export const onboardingSampleRateLimiter = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const rateLimiterRes = await onboardingRateLimiter.consume(getClientIp(req));
    res.setHeader("Retry-After", Math.round(rateLimiterRes.msBeforeNext / 1000));
    res.setHeader("X-RateLimit-Limit", "10");
    res.setHeader("X-RateLimit-Remaining", rateLimiterRes.remainingPoints);
    res.setHeader(
      "X-RateLimit-Reset",
      new Date(Date.now() + rateLimiterRes.msBeforeNext).toISOString(),
    );
    next();
  } catch (error: unknown) {
    if (error instanceof Error) {
      logger.error("OnboardingRateLimiter", error.message);
      res.status(500).json({ error: "Internal Server Error" });
      return;
    }
    const rlRes = error as RateLimiterRes;
    res.setHeader("Retry-After", Math.round(rlRes.msBeforeNext / 1000));
    res.setHeader("X-RateLimit-Limit", "10");
    res.setHeader("X-RateLimit-Remaining", "0");
    res.setHeader(
      "X-RateLimit-Reset",
      new Date(Date.now() + rlRes.msBeforeNext).toISOString(),
    );
    res.status(429).json({
      error: "Too many onboarding requests. Please try again shortly.",
      code: "RATE_LIMITED",
      retryable: true,
      retryAfter: Math.round(rlRes.msBeforeNext / 1000),
    });
  }
};
