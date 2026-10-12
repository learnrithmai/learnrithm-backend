/**
 * AI Rate Limiter Middleware
 *
 * Per-user rate limiting for AI endpoints based on subscription plan.
 *
 * BUG-005/013/004/018 fix (2026-10-12): the old single bucket counted EVERY
 * /ai request — including GET /ai/jobs/:jobId status polls — against a tiny
 * budget (free: 20/hour in prod). The mobile client polls job status every 2s
 * for up to 5 minutes (expo/src/utils/jobPolling.ts), so ONE legitimate course
 * generation consumed ~45 points and exhausted the free budget within 40
 * seconds. Every poll after that 429'd ("You have exceeded your AI usage
 * limit. Please try again in N seconds"), the polling loop aborted after 10
 * consecutive errors (user sees "generation failed" while the server job was
 * still running = BUG-013), and the post-course quiz call 429'd (BUG-018).
 *
 * Now there are TWO buckets per user:
 *   1. generation (expensive AI calls) — free 120/hour, premium 600/hour
 *   2. status (GET /ai/jobs/:id polls)  — 600 per 5 minutes, all users
 *
 * Sizing rationale: a heavy legitimate hour is course generation with a few
 * retries + ~10 subtopic quizzes + analyses ≈ 30-40 calls; 120 gives 3x
 * headroom while still rejecting scripted abuse (2 generations/min sustained).
 * The status bucket admits 2 polls/sec sustained — 4x the client's polling
 * rate — but rate-caps a hammering client.
 *
 * All limits are env-overridable (AI_RATE_LIMIT_*) so production sizing can be
 * tuned without a code change, and so a local instance can be booted with
 * production values to reproduce prod behaviour.
 *
 * Uses rate-limiter-flexible with in-memory storage (same as the global rate limiter).
 * Keyed by userId, not IP — so limits follow the authenticated user.
 */

import { RateLimiterMemory, RateLimiterRes } from "rate-limiter-flexible";
import { Request, Response, NextFunction } from "express";
import logger from "../../utils/chalkLogger";
import { isUserPro } from "../../utils/paymentUtils";
import type { User } from "@prisma/client";

// ---------------------------------------------------------------------------
// Tier configuration
// ---------------------------------------------------------------------------

const isDevelopment = process.env.NODE_ENV === 'development';
// Dev keeps a 10x multiplier so test suites never trip the limiter; prod uses
// the configured values (env override > built-in default).
const devMultiplier = isDevelopment ? 10 : 1;

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const TIERS = {
  free: {
    points: intEnv("AI_RATE_LIMIT_FREE_PER_HOUR", 120) * devMultiplier,
    duration: 3600,
  },
  premium: {
    points: intEnv("AI_RATE_LIMIT_PREMIUM_PER_HOUR", 600) * devMultiplier,
    duration: 3600,
  },
  status: {
    // GET /ai/jobs/:jobId status polls only — 600 per 5 minutes for all users.
    points: intEnv("AI_RATE_LIMIT_STATUS_POINTS", 600),
    duration: intEnv("AI_RATE_LIMIT_STATUS_WINDOW_SEC", 300),
  },
} as const;

// Separate limiters per tier to avoid key collisions
const freeLimiter = new RateLimiterMemory({
  keyPrefix: "ai_free",
  points: TIERS.free.points,
  duration: TIERS.free.duration,
});

const premiumLimiter = new RateLimiterMemory({
  keyPrefix: "ai_premium",
  points: TIERS.premium.points,
  duration: TIERS.premium.duration,
});

const statusLimiter = new RateLimiterMemory({
  keyPrefix: "ai_status",
  points: TIERS.status.points,
  duration: TIERS.status.duration,
});

/** Exported so tests can assert the exact configured limits. */
export const aiRateLimiterConfig = {
  freePoints: TIERS.free.points,
  premiumPoints: TIERS.premium.points,
  statusPoints: TIERS.status.points,
  statusDurationSec: TIERS.status.duration,
  freeWindowSec: TIERS.free.duration,
  premiumWindowSec: TIERS.premium.duration,
};

// ---------------------------------------------------------------------------
// Status-poll detection
//
// The limiter is mounted at router.use("/ai", frontendSessionAuth, aiRateLimiter,
// aiRouter) so req.path is relative to the /api/v2 router ("/ai/jobs/:jobId")
// while req.originalUrl carries the full path. Check both so the cheap bucket
// applies no matter where the limiter ends up mounted.
// ---------------------------------------------------------------------------

export function isJobStatusRequest(req: Pick<Request, "method" | "path" | "originalUrl">): boolean {
  if (req.method !== "GET") return false;
  return (
    /^\/ai\/jobs\/[^/]+$/.test(req.path) ||
    /^\/api\/v2\/ai\/jobs\/[^/]+$/.test(req.originalUrl || "")
  );
}

// ---------------------------------------------------------------------------
// Helper: determine if a user has premium access.
// B-2: routed through the unified entitlement check (isUserPro →
// getUnifiedSubscriptionStatus) so RC isPro+expiry, Polar/Paystack active subs,
// and the legacy plan field all agree. No more divergence from usageUtils.
// Exported so tests can assert enforcement-path agreement.
// ---------------------------------------------------------------------------
export async function isPremiumUser(user: { id?: string } | undefined): Promise<boolean> {
  if (!user?.id) return false;
  try {
    return await isUserPro(user as unknown as User);
  } catch (err) {
    // Fail closed: on lookup error, treat as free so we never accidentally grant
    // premium limits. The unified check is self-sufficient (fetches subs itself).
    logger.warn(
      "AIRateLimiter: entitlement lookup failed, defaulting to free tier:",
      err instanceof Error ? err.message : String(err),
    );
    return false;
  }
}

// ---------------------------------------------------------------------------
// Middleware
// ---------------------------------------------------------------------------

export const aiRateLimiter = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    // req.user is set by frontendSessionAuth (or passport auth) and is the full
    // DB User row, so it carries isPro / plan / subscriptionExpiresAt / etc.
    const user = req.user as { id?: string } | undefined;

    if (!user?.id) {
      // Should never happen — auth middleware runs first
      res.status(401).json({ error: "Authentication required for AI endpoints" });
      return;
    }

    // Status polls ride a separate generous bucket: they are in-memory map
    // reads, not OpenAI spend, and must never starve a user's real generation
    // budget (BUG-005 root cause).
    if (isJobStatusRequest(req)) {
      const rlRes = await statusLimiter.consume(user.id);
      res.setHeader("X-RateLimit-Limit", TIERS.status.points);
      res.setHeader("X-RateLimit-Remaining", rlRes.remainingPoints);
      res.setHeader(
        "X-RateLimit-Reset",
        new Date(Date.now() + rlRes.msBeforeNext).toISOString(),
      );
      next();
      return;
    }

    const premium = await isPremiumUser(user);
    const limiter = premium ? premiumLimiter : freeLimiter;
    const tier = premium ? TIERS.premium : TIERS.free;

    const rateLimiterRes = await limiter.consume(user.id);

    // Set standard rate-limit headers
    res.setHeader("X-RateLimit-Limit", tier.points);
    res.setHeader("X-RateLimit-Remaining", rateLimiterRes.remainingPoints);
    res.setHeader(
      "X-RateLimit-Reset",
      new Date(Date.now() + rateLimiterRes.msBeforeNext).toISOString(),
    );

    next();
  } catch (error) {
    if (error instanceof Error) {
      logger.error("AIRateLimiter", error.message);
      res.status(500).json({ error: "Internal Server Error" });
      return;
    }

    // RateLimiterRes thrown when limit exceeded
    const rlRes = error as RateLimiterRes;
    const retryAfterSec = Math.ceil(rlRes.msBeforeNext / 1000);
    const isStatus = isJobStatusRequest(req);

    // Cap Retry-After at 60s: a stalled client waiting an hour to retry a poll
    // is worse than a bounded backoff-and-retry (BUG-005 "try again in 3600s").
    res.setHeader("Retry-After", Math.min(retryAfterSec, 60));
    res.setHeader("X-RateLimit-Limit", rlRes.consumedPoints + rlRes.remainingPoints);
    res.setHeader("X-RateLimit-Remaining", 0);
    res.setHeader(
      "X-RateLimit-Reset",
      new Date(Date.now() + rlRes.msBeforeNext).toISOString(),
    );

    const user = req.user as { id?: string } | undefined;
    logger.warning(
      "AIRateLimiter",
      `User ${user?.id?.substring(0, 8)}... exceeded AI ${isStatus ? "status-poll" : "generation"} rate limit. Retry after ${retryAfterSec}s`,
    );

    res.status(429).json({
      error: isStatus ? "Too many status checks" : "AI rate limit exceeded",
      retryAfter: retryAfterSec,
      message: isStatus
        ? `Too many status checks. Please slow down and try again in ${retryAfterSec} seconds.`
        : `You have exceeded your AI usage limit. Please try again in ${retryAfterSec} seconds.`,
    });
  }
};
