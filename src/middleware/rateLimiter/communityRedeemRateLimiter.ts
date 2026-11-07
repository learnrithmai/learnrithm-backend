/**
 * Community code redemption rate limiter — caps how many REDEEM attempts a
 * user may make per hour. Codes are guessable-shaped (SLUG-XXXXX), so this
 * guards against a client brute-forcing the 5-char tail. Keyed by user id
 * (frontendSessionAuth runs first at the route level), NOT by IP, so one
 * user behind a shared NAT cannot lock out classmates.
 */

import { RateLimiterMemory, RateLimiterRes } from "rate-limiter-flexible";
import { Request, Response, NextFunction } from "express";
import logger from "@/utils/chalkLogger";

const isDevelopment = process.env.NODE_ENV === "development";
const limiter = new RateLimiterMemory({
  keyPrefix: "community_redeem",
  points: isDevelopment ? 100 : 10,
  duration: 3600,
});

export const communityRedeemRateLimiter = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    // req.user is set by frontendSessionAuth before this runs.
    const user = req.user as { id?: string } | undefined;

    if (!user?.id) {
      // Should never happen — auth middleware runs first
      res.status(401).json({ error: "Authentication required" });
      return;
    }

    await limiter.consume(user.id);

    next();
  } catch (error) {
    if (error instanceof Error) {
      logger.error("communityRedeemRateLimiter", error.message);
      res.status(500).json({ error: "Internal Server Error" });
      return;
    }

    // RateLimiterRes thrown when limit exceeded
    const rlRes = error as RateLimiterRes;
    const retryAfterSec = Math.ceil(rlRes.msBeforeNext / 1000);
    res.setHeader("Retry-After", retryAfterSec);
    res.status(429).json({
      error: "Too many redemption attempts, try again later",
      retryAfter: retryAfterSec,
    });
  }
};

export default communityRedeemRateLimiter;
