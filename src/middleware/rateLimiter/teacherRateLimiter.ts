/**
 * AI Teacher rate limiter — caps how many classes a user may start
 * per hour (credits meter the minutes; this guards mint abuse — e.g. a client
 * loop minting sessions). Applied to the MINT route only: balance polling and
 * settle must never be throttled.
 */

import { RateLimiterMemory, RateLimiterRes } from "rate-limiter-flexible";
import { Request, Response, NextFunction } from "express";
import logger from "@/utils/chalkLogger";

const isDevelopment = process.env.NODE_ENV === "development";
const limiter = new RateLimiterMemory({
  keyPrefix: "teacher_start",
  points: isDevelopment ? 100 : 20,
  duration: 3600,
});

/** Voice tokens for quizzes: one per quiz (plus a refresh every 30 min). */
const voiceLimiter = new RateLimiterMemory({
  keyPrefix: "teacher_voice",
  points: isDevelopment ? 300 : 60,
  duration: 3600,
});

export const teacherRateLimiter = (req: Request, res: Response, next: NextFunction) => limit(limiter, req, res, next);
export const teacherVoiceRateLimiter = (req: Request, res: Response, next: NextFunction) => limit(voiceLimiter, req, res, next);

async function limit(
  rl: RateLimiterMemory,
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    // req.user is set by frontendSessionAuth (mount-level) before this runs.
    const user = req.user as { id?: string } | undefined;

    if (!user?.id) {
      // Should never happen — auth middleware runs first
      res.status(401).json({ error: "Authentication required" });
      return;
    }

    await rl.consume(user.id);

    next();
  } catch (error) {
    if (error instanceof Error) {
      logger.error("teacherRateLimiter", error.message);
      res.status(500).json({ error: "Internal Server Error" });
      return;
    }

    // RateLimiterRes thrown when limit exceeded
    const rlRes = error as RateLimiterRes;
    const retryAfterSec = Math.ceil(rlRes.msBeforeNext / 1000);
    res.setHeader("Retry-After", retryAfterSec);
    res.status(429).json({
      error: "Too many requests. Try again later.",
      retryAfter: retryAfterSec,
    });
  }
}
