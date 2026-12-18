import { RateLimiterMemory } from "rate-limiter-flexible";
import { Request, Response, NextFunction } from "express";
import logger from "../../utils/chalkLogger";
import { getClientIp } from "../../utils/clientIp";

/**
 * Per-IP limiters for the PUBLIC no-account quiz endpoints (live quiz guests
 * and challenge links, used by the iOS App Clip and the web fallback pages).
 * There is no user to key on. A whole class can sit behind one school address
 * and a 20-question live quiz is about 25 calls per player, so reads/answers
 * get a wide bucket (CLIP_PUBLIC_RATE_LIMIT_PER_HOUR, default 6,000 / hour /
 * IP) and the two calls that create rows (join, challenge attempt) a tighter
 * one (CLIP_PUBLIC_WRITE_RATE_LIMIT_PER_HOUR, default 300 / hour / IP).
 */
const fromEnv = (name: string, fallback: number) => {
  const parsed = parseInt(process.env[name] || "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const readLimiter = new RateLimiterMemory({
  keyPrefix: "clip_public",
  points: fromEnv("CLIP_PUBLIC_RATE_LIMIT_PER_HOUR", 6000),
  duration: 3600,
});
const writeLimiter = new RateLimiterMemory({
  keyPrefix: "clip_public_write",
  points: fromEnv("CLIP_PUBLIC_WRITE_RATE_LIMIT_PER_HOUR", 300),
  duration: 3600,
});

const make = (limiter: RateLimiterMemory) => async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    await limiter.consume(getClientIp(req));
    next();
  } catch (error: unknown) {
    if (error instanceof Error) {
      // Limiter fault, not a rejection: do not block play.
      logger.error("ClipPublicRateLimiter", error.message);
      next();
      return;
    }
    res.status(429).json({ error: "Too many requests. Try again in a little while.", code: "RATE_LIMITED" });
  }
};

export const clipPublicRateLimiter = make(readLimiter);
export const clipPublicWriteRateLimiter = make(writeLimiter);
