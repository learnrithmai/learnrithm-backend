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

interface FrontendSessionPayload extends JwtPayload {
  user?: {
    id: string;
    email?: string;
    name?: string;
  };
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

    console.log('[DEBUG] frontendSessionAuth - Request path:', req.path);
    console.log('[DEBUG] frontendSessionAuth - Auth header:', authHeader ? `${authHeader.substring(0, 20)}...` : 'missing');

    if (!authHeader?.startsWith("Bearer ")) {
      console.log('[DEBUG] frontendSessionAuth - Missing or invalid Bearer token');
      res.status(401).json({ error: "Authentication required" });
      return;
    }

    const token = authHeader.substring(7);
    console.log('[DEBUG] frontendSessionAuth - Token length:', token.length);
    console.log('[DEBUG] frontendSessionAuth - Token preview:', token.substring(0, 30) + '...');

    // Verify the JWT with the shared secret
    let payload: FrontendSessionPayload;
    try {
      payload = jwt.verify(token, ENV.JWT_SECRET) as FrontendSessionPayload;
      console.log('[DEBUG] frontendSessionAuth - Token verified successfully');
      console.log('[DEBUG] frontendSessionAuth - Payload:', JSON.stringify(payload, null, 2));
    } catch (err) {
      console.log('[DEBUG] frontendSessionAuth - Token verification failed:', err);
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

    // Look up user in database
    const user = await prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user) {
      res.status(401).json({ error: "User not found" });
      return;
    }

    if (user.archived) {
      res.status(401).json({ error: "Account is disabled" });
      return;
    }

    // Attach user to request
    req.user = user;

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
