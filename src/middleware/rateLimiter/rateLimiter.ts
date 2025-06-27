import { RateLimiterMemory, RateLimiterRes } from "rate-limiter-flexible";
import { Request, Response, NextFunction } from "express";

// Increase points for production environment
const points = process.env.NODE_ENV === "production" ? 30 : 10; // More lenient in production

const rateLimiter = new RateLimiterMemory({
  points, // 30 requests in production, 10 in development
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

  try {
    const rateLimiterRes = await rateLimiter.consume(req.ip || "unknown");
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
      console.error(error);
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
      console.warn(
        `Rate limit exceeded for IP ${req.ip}. Retry after ${rateLimiterRes.msBeforeNext} ms.`,
      );
      // Do NOT call next() here - it will cause the request to continue processing
      // after we've already sent a response
    }
  }
};
