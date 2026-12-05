import { RateLimiterMemory } from "rate-limiter-flexible";
import { Request, Response, NextFunction } from "express";
import { getClientIp } from "../../utils/clientIp";

/**
 * Per-IP limit for the PUBLIC certificate check (GET /course/certificate/verify).
 *
 * Certificate ids cannot be guessed, but the endpoint is anonymous and returns
 * a learner's name, so it gets its own small bucket: enough for an employer
 * checking a stack of certificates, not for scanning.
 */
const limiter = new RateLimiterMemory({ keyPrefix: "certificate_verify", points: 60, duration: 60 });

export const certificateVerifyRateLimiter = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    await limiter.consume(getClientIp(req));
    next();
  } catch {
    res.status(429).json({ success: false, valid: false, message: "Too many checks. Please wait a minute and try again." });
  }
};
