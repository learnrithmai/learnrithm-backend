/**
 * Avatar tutor rate limiter — caps how many tutor SESSIONS a user may start
 * per hour (credits meter the minutes; this guards mint abuse — e.g. a client
 * loop minting sessions). Applied to the MINT route only: balance polling and
 * settle must never be throttled.
 */

import { RateLimiterMemory, RateLimiterRes } from "rate-limiter-flexible";
import { Request, Response, NextFunction } from "express";
import logger from "@/utils/chalkLogger";

const isDevelopment = process.env.NODE_ENV === "development";
const limiter = new RateLimiterMemory({
  keyPrefix: "avatar_mint",
  points: isDevelopment ? 100 : 10,
  duration: 3600,
});

export const avatarRateLimiter = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    // req.user is set by frontendSessionAuth (mount-level) before this runs.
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
      logger.error("avatarRateLimiter", error.message);
      res.status(500).json({ error: "Internal Server Error" });
      return;
    }

    // RateLimiterRes thrown when limit exceeded
    const rlRes = error as RateLimiterRes;
    const retryAfterSec = Math.ceil(rlRes.msBeforeNext / 1000);
    res.setHeader("Retry-After", retryAfterSec);
    res.status(429).json({
      error: "Too many tutor sessions started",
      retryAfter: retryAfterSec,
    });
  }
};
