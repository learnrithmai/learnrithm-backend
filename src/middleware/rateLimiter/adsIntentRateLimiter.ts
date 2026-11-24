import { RateLimiterMemory } from "rate-limiter-flexible";
import { Request, Response, NextFunction } from "express";
import logger from "../../utils/chalkLogger";
import { getClientIp } from "../../utils/clientIp";

/**
 * IP-based rate limiter for the PUBLIC ad-intent endpoint (POST /ads/intent).
 *
 * The endpoint is anonymous: the mobile app's onboarding and signup screens
 * show the Hola banner before the user has an account, so there is no user id
 * to key on. Each request is one small model call (~150 tokens), so an
 * isolated per-IP bucket bounds the cost/abuse surface without touching the
 * rest of the API (same pattern as onboardingRateLimiter).
 *
 * Limit: 10,000 requests / hour / IP by default (owner decision 2026-11-24).
 * The app asks at most once per screen or conversation state, and campus
 * networks and mobile carriers put many learners behind one address, so the
 * bucket is deliberately large. At this size it stops a runaway client, not
 * a determined abuser: each request is one model call, so watch the AI spend.
 *
 * Over the limit the endpoint answers its normal "no message" shape with a
 * 200, not a 429: the client then shows no AI message, and this endpoint must
 * never be the reason a banner breaks.
 */
const points = (() => {
  const parsed = parseInt(process.env.ADS_INTENT_RATE_LIMIT_PER_HOUR || "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 10000;
})();

const limiter = new RateLimiterMemory({
  keyPrefix: "ads_intent",
  points,
  duration: 3600,
});

export const adsIntentRateLimiter = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    await limiter.consume(getClientIp(req));
    next();
  } catch (error: unknown) {
    if (error instanceof Error) {
      // Limiter failure, not a limit hit: do not block the banner on it.
      logger.error("AdsIntentRateLimiter", error.message);
      next();
      return;
    }
    res.status(200).json({ message: null, commercial: false });
  }
};
