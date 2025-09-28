import { Request, Response, NextFunction } from 'express';
import { RateLimiterMemory } from 'rate-limiter-flexible';
import log from '@/utils/chalkLogger';

// Global blacklist for problematic IPs (shared across all webhook endpoints)
const globalBlacklist = new Map<string, number>();
const GLOBAL_BLACKLIST_DURATION = 3600000; // 1 hour

/**
 * Check if IP is globally blacklisted
 */
function isGloballyBlacklisted(ip: string): boolean {
    const blacklistTime = globalBlacklist.get(ip);
    if (!blacklistTime) return false;

    // Check if blacklist has expired
    if (Date.now() - blacklistTime > GLOBAL_BLACKLIST_DURATION) {
        globalBlacklist.delete(ip);
        return false;
    }

    return true;
}

/**
 * Add IP to global blacklist
 */
export function addToGlobalBlacklist(ip: string): void {
    globalBlacklist.set(ip, Date.now());
}

/**
 * Silent blacklist check middleware - no logging, immediate rejection
 */
export function silentBlacklistCheck(
    req: Request,
    res: Response,
    next: NextFunction
): void {
    const clientIP = req.ip || req.connection.remoteAddress || 'unknown';

    if (isGloballyBlacklisted(clientIP)) {
        // Silently reject with minimal response
        res.status(403).end();
        return;
    }

    next();
}

/**
 * Enhanced rate limiter specifically for webhook endpoints
 * More aggressive rate limiting to prevent abuse
 */
const webhookGlobalRateLimiter = new RateLimiterMemory({
    points: 100, // Allow 100 requests
    duration: 60, // Per minute
    blockDuration: 300, // Block for 5 minutes if exceeded
});

/**
 * Per-IP rate limiter for webhooks
 */
const webhookPerIPRateLimiter = new RateLimiterMemory({
    points: 20, // Allow 20 requests per IP
    duration: 60, // Per minute
    blockDuration: 600, // Block for 10 minutes
});

/**
 * Global webhook rate limiting middleware
 * Apply this before any webhook processing
 */
export async function webhookRateLimit(
    req: Request,
    res: Response,
    next: NextFunction
): Promise<void> {
    try {
        const clientIP = req.ip || req.connection.remoteAddress || 'unknown';

        // Check global rate limit
        await webhookGlobalRateLimiter.consume('global');

        // Check per-IP rate limit
        await webhookPerIPRateLimiter.consume(clientIP);

        next();
    } catch {
        const clientIP = req.ip || req.connection.remoteAddress || 'unknown';
        log.warn('Webhook Rate Limited', `Blocked request from ${clientIP} - rate limit exceeded`);

        res.status(429).json({
            error: 'Too many requests',
            message: 'Webhook rate limit exceeded. Please try again later.'
        });
    }
}

/**
 * Security headers middleware for webhooks
 */
export function webhookSecurityHeaders(
    req: Request,
    res: Response,
    next: NextFunction
): void {
    // Add security headers
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-XSS-Protection', '1; mode=block');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');

    next();
}

/**
 * Combined webhook security middleware stack
 */
export const webhookSecurityMiddleware = [
    silentBlacklistCheck,  // First: silent blacklist check
    webhookSecurityHeaders,
    webhookRateLimit
];