import { RateLimiterMemory, RateLimiterRes } from "rate-limiter-flexible";
import { Request, Response, NextFunction } from "express";
import logger from "../../utils/chalkLogger";
import { getClientIp } from "../../utils/clientIp";

// Increase points for production environment
const points = process.env.NODE_ENV === "production" ? 30 : 60; // More lenient in development for course generation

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
  // TEMP(verify): echo resolved IP + raw headers so we can confirm cf-connecting-ip
  // reaches the container. Remove once verified.
  res.setHeader(
    "x-debug-ip",
    JSON.stringify({
      resolved: clientIp,
      cf: req.headers["cf-connecting-ip"] ?? null,
      xff: req.headers["x-forwarded-for"] ?? null,
      reqIp: req.ip ?? null,
    }),
  );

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
