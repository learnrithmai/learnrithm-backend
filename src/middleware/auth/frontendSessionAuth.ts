/**
 * Frontend Session Authentication Middleware
 *
 * Verifies JWTs created by the Frontend's AuthService.encrypt() method.
 * The Frontend creates session JWTs with payload: { user: { id, email, name, ... }, iat, exp }
 * using HS256 + the shared JWT_SECRET.
 *
 * This middleware:
 * 1. Extracts Bearer token from Authorization header
 * 2. Verifies with jsonwebtoken using JWT_SECRET
 * 3. Accepts both Frontend format (payload.user.id) and Backend format (payload.sub)
 * 4. Looks up user in DB, sets req.user
 */

import { Request, Response, NextFunction } from "express";
import jwt, { JwtPayload } from "jsonwebtoken";
import { ENV } from "@/validations/envSchema";
import prisma from "@/config/db/prisma";
import logger from "@/utils/chalkLogger";
import { isDev } from "@/config/const";
import type { User as PrismaUser } from "@prisma/client";

interface FrontendSessionPayload extends JwtPayload {
  user?: {
    id: string;
    email?: string;
    name?: string;
  };
}

// ─── Short-TTL User Cache ──────────────────────────────────────
// Avoids a DB round-trip on every protected request.
// TTL is short (30s) so changes to archived/isPro/status propagate
// within a single polling window. No explicit invalidation needed.
const USER_CACHE_TTL_MS = 30_000;
interface UserCacheEntry {
  user: PrismaUser | null;
  expiresAt: number;
}
const userCache = new Map<string, UserCacheEntry>();

/** Lookup a user by id, returning a cached value if fresh. */
async function getCachedUser(userId: string) {
  const cached = userCache.get(userId);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.user;
  }
  const user = await prisma.user.findUnique({ where: { id: userId } });
  userCache.set(userId, { user: user as PrismaUser | null, expiresAt: Date.now() + USER_CACHE_TTL_MS });
  return user;
}

/** Invalidate the cache for a specific user (call after auth-relevant mutations). */
export function invalidateUserCache(userId: string): void {
  userCache.delete(userId);
}

/**
 * Middleware that authenticates requests using Frontend session JWTs.
 * Compatible with both Frontend session format and standard Backend JWTs.
 *
 * Usage:
 *   router.post('/checkout', frontendSessionAuth, asyncWrapper(handler));
 */
const frontendSessionAuth = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const authHeader = req.headers.authorization;

    if (isDev) {
      logger.debug("FrontendSessionAuth", `Authenticating ${req.method} ${req.path}`);
    }

    if (!authHeader?.startsWith("Bearer ")) {
      if (isDev) logger.debug("FrontendSessionAuth", "Missing or invalid Bearer token");
      res.status(401).json({ error: "Authentication required" });
      return;
    }

    const token = authHeader.substring(7);

    // Verify the JWT with the frontend session HMAC key. SECURITY (dd
    // remediation): this used to verify with JWT_SECRET directly, so the
    // backend session-signing secret doubled as the frontend HMAC key.
    // FRONTEND_HMAC_KEY splits the roles; JWT_SECRET stays as the fallback
    // (front-end contract — sessions must keep verifying until the web-app
    // is deployed signing with the new key). Rotating it is a coordinated
    // backend + web-app change.
    const frontendHmacKey = ENV.FRONTEND_HMAC_KEY || ENV.JWT_SECRET;
    let payload: FrontendSessionPayload;
    try {
      payload = jwt.verify(token, frontendHmacKey) as FrontendSessionPayload;
      if (isDev) logger.debug("FrontendSessionAuth", "Token verified");
    } catch (err) {
      if (isDev) {
        logger.debug(
          "FrontendSessionAuth",
          `Token verification failed: ${err instanceof Error ? err.message : err}`,
        );
      }
      if (err instanceof jwt.TokenExpiredError) {
        res.status(401).json({ error: "Session expired" });
        return;
      }
      res.status(401).json({ error: "Invalid session token" });
      return;
    }

    // Extract user ID from either Frontend format or Backend format
    const userId = payload.user?.id || payload.sub;

    if (!userId) {
      logger.warning(
        "FrontendSessionAuth",
        "Token verified but no user ID found in payload"
      );
      res.status(401).json({ error: "Invalid token payload" });
      return;
    }

    // Look up user in database (uses 30s TTL cache to avoid a round-trip per request)
    const user = await getCachedUser(userId);

    if (!user) {
      res.status(401).json({ error: "User not found" });
      return;
    }

    if (user.archived) {
      res.status(401).json({ error: "Account is disabled" });
      return;
    }

    // Attach user to request
    req.user = user as any;

    if (process.env.NODE_ENV === "development") {
      logger.debug(
        "FrontendSessionAuth",
        `Authenticated user: ${user.email}`
      );
    }

    next();
  } catch (error) {
    logger.error(
      "FrontendSessionAuth",
      `Authentication error: ${error instanceof Error ? error.message : error}`
    );
    res.status(500).json({ error: "Authentication failed" });
  }
};

export default frontendSessionAuth;
