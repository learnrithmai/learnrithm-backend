import { RateLimiterMemory, RateLimiterRes } from "rate-limiter-flexible";
import { Request, Response, NextFunction } from "express";
import logger from "../../utils/chalkLogger";
import { getClientIp } from "../../utils/clientIp";

// Rate limit per IP per 60s. The dashboard alone fires ~10-15 parallel API
// calls on load (progress, daily-tasks, courses, quizzes, subscription verify,
// expo-token, chat, etc.), so 30/min was too tight and caused 429 cascades.
// 200/min still blocks automated abuse while letting the app breathe.
const points = process.env.NODE_ENV === "production" ? 500 : 600;

const rateLimiter = new RateLimiterMemory({
  points, // 30 requests in production, 60 in development
  duration: 60, // per 60 seconds
});

export const rateLimiterMiddleware = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  // Skip rate limiting for static resources to improve performance
  if (req.path.startsWith("/static/") || req.path.startsWith("/images/")) {
    return next();
  }

  const clientIp = getClientIp(req);

  try {
    const rateLimiterRes = await rateLimiter.consume(clientIp);
    res.setHeader("Retry-After", rateLimiterRes.msBeforeNext / 1000);
    res.setHeader("X-RateLimit-Limit", points);
    res.setHeader("X-RateLimit-Remaining", rateLimiterRes.remainingPoints);
    res.setHeader(
      "X-RateLimit-Reset",
      new Date(Date.now() + rateLimiterRes.msBeforeNext).toISOString(),
    );
    next();
  } catch (error) {
    if (error instanceof Error) {
      logger.error("Rate Limiter Error", error.message);
      res.status(500).send("Internal Server Error");
    } else {
      const rateLimiterRes = error as RateLimiterRes; // Explicitly cast error
      res.setHeader("Retry-After", rateLimiterRes.msBeforeNext / 1000);
      res.setHeader("X-RateLimit-Limit", points);
      res.setHeader("X-RateLimit-Remaining", 0);
      res.setHeader(
        "X-RateLimit-Reset",
        new Date(Date.now() + rateLimiterRes.msBeforeNext).toISOString(),
      );
      res.status(429).send("Too Many Requests");
      logger.warning("Rate Limit Exceeded", `IP ${clientIp} exceeded limit. Retry after ${Math.round(rateLimiterRes.msBeforeNext / 1000)}s`);
      // Do NOT call next() here - it will cause the request to continue processing
      // after we've already sent a response
    }
  }
};
