import { Request, Response, NextFunction } from 'express';
import express from 'express';
import crypto from 'crypto';
import { ENV } from '@/validations/envSchema';
import log from '@/utils/chalkLogger';
import { RateLimiterMemory } from 'rate-limiter-flexible';
import { asyncWrapper } from '@/middleware/asyncWrapper';
import { addToGlobalBlacklist } from '@/middleware/webhook-security';

// Known Polar webhook IP ranges (update as needed)
// These are common AWS/cloud IPs that Polar might use
const POLAR_WEBHOOK_IPS = [
    '3.134.238.10', // Current IP from logs
    // Add more Polar webhook IPs as they're discovered
];

// Rate limiter for invalid webhook attempts
const webhookRateLimiter = new RateLimiterMemory({
    points: 5, // Number of attempts
    duration: 300, // Per 5 minutes (300 seconds)
    blockDuration: 600, // Block for 10 minutes
});

// Ultra-aggressive rate limiter specifically for known Polar IPs without signatures
const polarIPRateLimiter = new RateLimiterMemory({
    points: 1, // Only allow 1 attempt
    duration: 300, // Per 5 minutes  
    blockDuration: 1800, // Block for 30 minutes
});

// Track logged warnings to prevent spam (IP -> last logged timestamp)
const loggedWarnings = new Map<string, number>();
const LOG_SUPPRESS_DURATION = 300000; // 5 minutes

// Auto-blacklist persistent offenders (IP -> blacklist timestamp)
const blacklistedIPs = new Map<string, number>();
const BLACKLIST_DURATION = 3600000; // 1 hour
const BLACKLIST_THRESHOLD = 5; // After 5 blocked attempts, blacklist
const offenderCounts = new Map<string, number>();

/**
 * Check if we should log a warning for this IP (rate limit logging)
 */
function shouldLogWarning(ip: string): boolean {
    const now = Date.now();
    const lastLogged = loggedWarnings.get(ip);

    if (!lastLogged || (now - lastLogged) > LOG_SUPPRESS_DURATION) {
        loggedWarnings.set(ip, now);
        return true;
    }

    return false;
}

/**
 * Check if IP is blacklisted and should be blocked entirely
 */
function isIPBlacklisted(ip: string): boolean {
    const blacklistTime = blacklistedIPs.get(ip);
    if (!blacklistTime) return false;

    // Check if blacklist has expired
    if (Date.now() - blacklistTime > BLACKLIST_DURATION) {
        blacklistedIPs.delete(ip);
        offenderCounts.delete(ip);
        return false;
    }

    return true;
}

/**
 * Track offender and potentially blacklist IP
 */
function trackOffender(ip: string): boolean {
    const count = (offenderCounts.get(ip) || 0) + 1;
    offenderCounts.set(ip, count);

    if (count >= BLACKLIST_THRESHOLD) {
        // Add to both local and global blacklists
        blacklistedIPs.set(ip, Date.now());
        addToGlobalBlacklist(ip);
        log.warn('IP Blacklisted', `IP ${ip} has been blacklisted for persistent abuse (${count} violations)`);
        return true;
    }

    return false;
}/**
 * Check if IP is from a known Polar webhook source
 */
function isPolarWebhookIP(ip: string): boolean {
    return POLAR_WEBHOOK_IPS.includes(ip);
}

/**
 * Raw body parser middleware for Polar webhooks
 * This preserves the raw body buffer needed for signature verification
 */
export const rawBodyParser = express.raw({
    type: 'application/json',
    limit: '10mb'
});

/**
 * Interface for request with raw body buffer
 */
export interface PolarWebhookRequest extends Request {
    rawBody?: Buffer;
    body: Buffer | Record<string, unknown>;
}

/**
 * Middleware to validate request before signature verification
 * Filters out obvious bots and applies rate limiting
 */
export async function validateWebhookRequest(
    req: PolarWebhookRequest,
    res: Response,
    next: NextFunction
): Promise<void> {
    const clientIP = req.ip || req.connection.remoteAddress || 'unknown';
    const userAgent = req.get('User-Agent') || '';
    const signature = req.get('Polar-Webhook-Signature');

    // First check: Is IP blacklisted?
    if (isIPBlacklisted(clientIP)) {
        log.debug('Blacklisted IP', `Blocked request from blacklisted IP ${clientIP}`);
        res.status(403).json({ error: 'Forbidden' });
        return;
    }

    // Check for obvious bot patterns in User-Agent
    const botPatterns = [
        /bot/i, /crawler/i, /spider/i, /scraper/i,
        /curl/i, /wget/i, /python-requests/i,
        /postman/i, /insomnia/i
    ];

    const isBot = botPatterns.some(pattern => pattern.test(userAgent));
    const isKnownPolarIP = isPolarWebhookIP(clientIP);

    // If no signature AND looks like a bot AND not from known Polar IP, silently reject
    if (!signature && isBot && !isKnownPolarIP) {
        log.debug('Bot Request', `Blocked bot request from ${clientIP}: ${userAgent}`);
        res.status(404).json({ error: 'Not found' }); // Return 404 to discourage further attempts
        return;
    }

    // If no signature but from known Polar IP, apply ultra-aggressive rate limiting
    if (!signature && isKnownPolarIP) {
        try {
            await polarIPRateLimiter.consume(clientIP);

            // Only log if we haven't logged for this IP recently
            if (shouldLogWarning(clientIP)) {
                log.warn('Polar Config Issue', `Request from known Polar IP ${clientIP} missing signature - check webhook configuration (suppressing further logs for 5min)`);
            }

            res.status(401).json({ error: 'Missing webhook signature' });
            return;
        } catch {
            // Rate limited - track offender and potentially blacklist
            const wasBlacklisted = trackOffender(clientIP);

            if (wasBlacklisted) {
                log.debug('Auto-Blacklisted', `IP ${clientIP} auto-blacklisted after repeated violations`);
            } else {
                log.debug('Polar Rate Limited', `Blocked repeated requests from known Polar IP ${clientIP}`);
            }

            res.status(429).json({ error: 'Too many requests' });
            return;
        }
    }

    // If no signature from unknown IP, apply rate limiting
    if (!signature) {
        try {
            await webhookRateLimiter.consume(clientIP);
            log.warn('Invalid Webhook', `No signature from ${clientIP} (${userAgent.substring(0, 50)})`);
            res.status(401).json({ error: 'Missing webhook signature' });
        } catch {
            // Rate limited - track offender and potentially blacklist
            const wasBlacklisted = trackOffender(clientIP);

            if (wasBlacklisted) {
                log.debug('Auto-Blacklisted', `IP ${clientIP} auto-blacklisted after repeated violations`);
            } else {
                log.warn('Rate Limited', `Blocked repeated invalid requests from ${clientIP}`);
            }

            res.status(429).json({ error: 'Too many requests' });
        }
        return;
    }

    next();
}

/**
 * Middleware to verify Polar webhook signature using HMAC SHA256
 * @param req - Express request object
 * @param res - Express response object  
 * @param next - Express next function
 */
export function verifyPolarSignature(
    req: PolarWebhookRequest,
    res: Response,
    next: NextFunction
): void {
    try {
        const signature = req.get('Polar-Webhook-Signature');
        const webhookSecret = ENV.POLAR_WEBHOOK_SECRET;

        if (!signature) {
            // This should not happen if validateWebhookRequest is used first
            log.debug('Signature Check', 'No signature header found (this should be caught earlier)');
            res.status(401).json({ error: 'Missing webhook signature' });
            return;
        }

        if (!webhookSecret) {
            log.error('Webhook Configuration', 'POLAR_WEBHOOK_SECRET environment variable is not configured');
            res.status(500).json({ error: 'Webhook secret not configured' });
            return;
        }

        // Get the raw body (should be Buffer from rawBodyParser middleware)
        const payload = req.rawBody || Buffer.from(JSON.stringify(req.body));

        if (!payload) {
            log.webhook('Payload Missing', 'No payload found in webhook request');
            res.status(400).json({ error: 'No payload found' });
            return;
        }

        // Compute HMAC SHA256 signature
        const computedSignature = crypto
            .createHmac('sha256', webhookSecret)
            .update(payload)
            .digest('hex');        // Expected format: "sha256=<hash>" or just "<hash>"
        const providedSignature = signature.startsWith('sha256=')
            ? signature.slice(7)
            : signature;

        // Use timing-safe comparison to prevent timing attacks
        const isValid = crypto.timingSafeEqual(
            Buffer.from(computedSignature, 'hex'),
            Buffer.from(providedSignature, 'hex')
        );

        if (!isValid) {
            const clientIP = req.ip || req.connection.remoteAddress || 'unknown';
            log.webhook('Signature Invalid', `Invalid signature from ${clientIP}`);
            res.status(401).json({ error: 'Invalid webhook signature' });
            return;
        }

        log.webhook('Signature Verified', 'Polar webhook signature verified successfully \u2713');
        next();

    } catch (error) {
        log.error('Webhook Error', error instanceof Error ? error.message : 'Signature verification failed');
        res.status(500).json({ error: 'Signature verification failed' });
    }
}

/**
 * Combined middleware stack for Polar webhooks
 * Handles validation, raw body parsing, and signature verification
 */
export const polarWebhookMiddleware = [
    asyncWrapper(validateWebhookRequest), // First: validate and filter requests (async)
    rawBodyParser,                        // Second: parse raw body
    (req: PolarWebhookRequest, _res: Response, next: NextFunction) => {
        // Store raw body for signature verification
        if (Buffer.isBuffer(req.body)) {
            req.rawBody = req.body;
            // Parse JSON for easier handling in controllers
            try {
                req.body = JSON.parse(req.body.toString());
            } catch (error) {
                log.debug('Webhook Parse', error instanceof Error ? error.message : 'Failed to parse JSON body');
            }
        }
        next();
    },
    verifyPolarSignature                  // Last: verify signature
];