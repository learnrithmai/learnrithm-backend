/**
 * Request Deduplication & Coalescing Middleware
 *
 * Two utilities:
 * 1. `requestDedupMiddleware` — for GET requests: if N identical requests
 *    (same method+URL+userId) arrive while one is in-flight, all N wait for
 *    the single upstream response and share it. Eliminates duplicate DB
 *    queries from React StrictMode double-fire or component re-renders.
 * 2. `dedupMutation` — higher-order wrapper for write endpoints: prevents
 *    double-submits (e.g. create-course hit twice) within a short window.
 */

import { Request, Response, NextFunction } from "express";
import { isDev } from "@/config/const";
import logger from "@/utils/chalkLogger";

// ─── GET: In-flight coalescing ─────────────────────────────────

interface CapturedResponse {
    statusCode: number;
    body: unknown;
    contentType?: string;
}

/** null = the first request finished without res.json(); duplicates run normally. */
const inflight = new Map<string, Promise<CapturedResponse | null>>();
const INFLIGHT_TTL_MS = 10_000; // safety: drop stale entries after 10s

function buildKey(req: Request): string {
    const userId =
        (req.user as { id?: string } | undefined)?.id || req.ip || "anon";
    return `${req.method}:${req.originalUrl}:${userId}`;
}

/**
 * GET coalescing — mount globally AFTER auth (so req.user is populated).
 * When identical GET requests arrive concurrently (React StrictMode,
 * overlapping component mounts), only the first one runs the handler.
 * The rest share the captured response.
 */
export function requestDedupMiddleware(
    req: Request,
    res: Response,
    next: NextFunction,
): void {
    // Only coalesce idempotent GET requests
    if (req.method !== "GET") return next();

    const key = buildKey(req);

    // If an identical request is already in flight, piggyback on it
    const existing = inflight.get(key);
    if (existing) {
        existing.then((result) => {
            // The first request answered without res.json() (a plain 404,
            // res.send, a redirect, a file): there's nothing to replay, so
            // handle this one normally instead of waiting forever.
            if (!result) {
                next();
                return;
            }
            if (result.contentType) {
                res.setHeader("Content-Type", result.contentType);
            }
            res.status(result.statusCode).json(result.body);
        });
        return;
    }

    // Capture the response so duplicates can share it
    const originalJson = res.json.bind(res);
    let settled = false;
    const responsePromise = new Promise<CapturedResponse | null>((resolve) => {
        res.json = (body?: unknown) => {
            if (!settled) {
                settled = true;
                const contentType = res.getHeader("content-type");
                resolve({
                    statusCode: res.statusCode,
                    body,
                    contentType: contentType ? String(contentType) : undefined,
                });
                // Clean up after a short delay (allow queued duplicates to drain)
                setTimeout(() => inflight.delete(key), 100);
            }
            return originalJson(body);
        };
        // Bug fix: a response that never calls res.json() used to leave this
        // promise pending, so every identical GET from the same IP for the
        // next 10s hung with no response (e.g. chatbots probing
        // /.well-known/openid-configuration during MCP discovery).
        res.on("close", () => {
            if (settled) return;
            settled = true;
            inflight.delete(key);
            resolve(null);
        });
    });

    inflight.set(key, responsePromise);
    // Safety cleanup in case res.json is never called
    setTimeout(() => inflight.delete(key), INFLIGHT_TTL_MS);

    next();
}

// ─── POST/PUT/DELETE: Duplicate-write prevention ───────────────

const recentWrites = new Map<string, number>();
const WRITE_DEDUP_WINDOW_MS = 5_000;

/**
 * Middleware for mutation endpoints.
 * Prevents the same user from submitting the exact same write twice within 5s.
 *
 * @example
 *   router.post("/generate-course", frontendSessionAuth, dedupMutation, asyncWrapper(handler));
 */
export function dedupMutation(
    req: Request,
    res: Response,
    next: NextFunction,
): void {
    if (req.method === "GET" || req.method === "OPTIONS") return next();

    const userId =
        (req.user as { id?: string } | undefined)?.id || req.ip || "anon";
    // Include a hash of the body so different writes aren't blocked
    const bodyKey = JSON.stringify(req.body || {}).slice(0, 200);
    const key = `${req.method}:${req.originalUrl}:${userId}:${bodyKey}`;

    const lastTime = recentWrites.get(key);
    const now = Date.now();
    if (lastTime && now - lastTime < WRITE_DEDUP_WINDOW_MS) {
        logger.warning(
            "RequestDedup",
            `Blocked duplicate ${req.method} ${req.originalUrl} within ${WRITE_DEDUP_WINDOW_MS / 1000}s window`,
        );
        res.status(409).json({
            success: false,
            error: "Duplicate request",
            message: "This action was just submitted. Please wait a few seconds.",
        });
        return;
    }

    recentWrites.set(key, now);
    // Prune old entries when map grows large
    if (recentWrites.size > 10_000) {
        for (const [k, t] of recentWrites) {
            if (now - t > WRITE_DEDUP_WINDOW_MS) recentWrites.delete(k);
        }
    }
    next();
}
