import { RateLimiterMemory } from "rate-limiter-flexible";
import { Request, Response, NextFunction } from "express";
import logger from "../../utils/chalkLogger";
import { getClientIp } from "../../utils/clientIp";

/**
 * Per-IP limiter for the PUBLIC Kito onboarding reply (POST
 * /onboarding-chat/reply). Onboarding runs before the student has an
 * account, so there is no user to key on. A signup makes about ten calls;
 * school and carrier networks put many students behind one address, so the
 * default bucket is 3,000 / hour / IP (ONBOARDING_CHAT_RATE_LIMIT_PER_HOUR).
 *
 * Over the limit it answers the normal "no reply" shape with a 200: the app
 * then shows Kito's fixed line and onboarding carries on.
 */
const points = (() => {
  const parsed = parseInt(process.env.ONBOARDING_CHAT_RATE_LIMIT_PER_HOUR || "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 3000;
})();

const limiter = new RateLimiterMemory({ keyPrefix: "kito_reply", points, duration: 3600 });

export const kitoReplyRateLimiter = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    await limiter.consume(getClientIp(req));
    next();
  } catch (error: unknown) {
    if (error instanceof Error) {
      logger.error("KitoReplyRateLimiter", error.message);
      next();
      return;
    }
    res.status(200).json({ reply: null });
  }
};
