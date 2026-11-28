import type { NextFunction, Request, Response } from "express";
import { RateLimiterMemory, RateLimiterRes } from "rate-limiter-flexible";
import { MCP_LIMITS } from "@/services/mcp/config";
import type { McpAuthExtra } from "@/services/mcp/oauthProvider";
import logger from "@/utils/chalkLogger";

// Keyed by learner + chatbot, not IP: every learner on Claude or ChatGPT
// reaches us from the same few provider IPs, so the global per-IP limiter
// would throttle them all together (that's why /mcp is mounted before it).
const perLearner = new RateLimiterMemory({ keyPrefix: "mcp_learner", points: MCP_LIMITS.toolCallsPerMinute, duration: 60 });
const perClient = new RateLimiterMemory({ keyPrefix: "mcp_client", points: MCP_LIMITS.clientCallsPerMinute, duration: 60 });

/** Runs after mcpTokenAuth (needs req.auth). */
export async function mcpRateLimiter(req: Request, res: Response, next: NextFunction): Promise<void> {
  const auth = req.auth;
  if (!auth) {
    next();
    return;
  }
  const userId = (auth.extra as McpAuthExtra | undefined)?.userId ?? "unknown";
  try {
    await perClient.consume(auth.clientId);
    await perLearner.consume(`${userId}:${auth.clientId}`);
    next();
  } catch (rejection) {
    if (rejection instanceof Error) {
      next(rejection);
      return;
    }
    const retryAfter = Math.ceil((rejection as RateLimiterRes).msBeforeNext / 1000);
    logger.warning("MCP", `rate limited user:${userId.slice(0, 8)}… client:${auth.clientId} for ${retryAfter}s`);
    res.setHeader("Retry-After", String(retryAfter));
    res.status(429).json({
      jsonrpc: "2.0",
      error: { code: -32000, message: `Too many Learnrithm requests. Try again in ${retryAfter}s.` },
      id: null,
    });
  }
}
