import type { Request } from "express";

/**
 * Resolve the real client IP for rate limiting, logging, and analytics.
 *
 * In the Cloudflare Containers setup (Worker -> container), Express's `req.ip`
 * can resolve to the container's internal gateway (e.g. 10.1.0.0) because the
 * last hop rewrites X-Forwarded-For. Cloudflare's `cf-connecting-ip` header
 * carries the true end-user IP and is forwarded through to the container, so
 * prefer it and fall back to req.ip.
 */
export function getClientIp(req: Request): string {
  const raw = req.headers["cf-connecting-ip"];
  const cf = Array.isArray(raw) ? raw[0] : raw;
  if (cf && cf.trim() !== "") return cf.split(",")[0]!.trim();
  return req.ip || "unknown";
}
