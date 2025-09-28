import { Request, Response, NextFunction } from 'express';
import logger from '@/utils/chalkLogger';
import { ENV } from '@/validations/envSchema';
import {
    SECURITY_BLOCKLIST,
    isDomainSuspicious,
    isUserAgentMalicious,
    shouldPathBypassOriginCheck,
    isIPWhitelisted,
    isUserAgentTrusted
} from './whitelist';

/**
 * Enhanced origin filtering with bot and spam detection
 */
export interface OriginCheckResult {
    allowed: boolean;
    reason: string;
    suspicious: boolean;
    origin: string;
    bypassReason?: string;
}

export function checkOriginSecurity(
    origin: string,
    referer?: string,
    userAgent?: string,
    path?: string,
    ip?: string
): OriginCheckResult {
    // Check if path should bypass origin checking
    if (path && shouldPathBypassOriginCheck(path)) {
        return {
            allowed: true,
            reason: 'Path bypasses origin check',
            suspicious: false,
            origin,
            bypassReason: `Path ${path} is in bypass list`
        };
    }

    // Check if IP is whitelisted
    if (ip && isIPWhitelisted(ip)) {
        return {
            allowed: true,
            reason: 'IP is whitelisted',
            suspicious: false,
            origin,
            bypassReason: `IP ${ip} is trusted`
        };
    }

    // Check if user agent is trusted (API clients)
    if (userAgent && isUserAgentTrusted(userAgent)) {
        return {
            allowed: true,
            reason: 'User agent is trusted',
            suspicious: false,
            origin,
            bypassReason: `User agent indicates trusted API client`
        };
    }

    // No origin provided (non-browser clients)
    if (!origin) {
        return {
            allowed: true,
            reason: 'No origin header (non-browser client)',
            suspicious: false,
            origin: 'none'
        };
    }

    // Check if origin is in the allowed list
    if (!Array.isArray(ENV.ALLOWED_ORIGINS)) {
        return {
            allowed: false,
            reason: 'Server misconfiguration - allowed origins not properly set',
            suspicious: false,
            origin
        };
    }

    // Exact match with allowed origins
    if (ENV.ALLOWED_ORIGINS.includes(origin)) {
        return {
            allowed: true,
            reason: 'Origin in allowed list',
            suspicious: false,
            origin
        };
    }

    // Check for malicious user agents first (highest priority)
    if (userAgent && isUserAgentMalicious(userAgent)) {
        return {
            allowed: false,
            reason: 'Malicious user agent detected',
            suspicious: true,
            origin
        };
    }

    // Check for suspicious domain patterns
    const isSuspiciousDomain = isDomainSuspicious(origin);

    // Additional checks for suspicious behavior
    let suspiciousFactors = 0;
    const reasons: string[] = [];

    if (isSuspiciousDomain) {
        suspiciousFactors++;
        reasons.push('Matches suspicious domain pattern');
    }

    if (referer && SECURITY_BLOCKLIST.suspiciousReferers.includes(referer.toLowerCase())) {
        suspiciousFactors++;
        reasons.push('Suspicious referer');
    }

    if (userAgent) {
        const ua = userAgent.toLowerCase();
        if (ua.includes('bot') || ua.includes('crawler') || ua.includes('spider')) {
            suspiciousFactors++;
            reasons.push('Bot user agent detected');
        }
    }

    // Origin not in allowed list
    return {
        allowed: false,
        reason: `Origin not in allowed list${reasons.length > 0 ? ' + ' + reasons.join(', ') : ''}`,
        suspicious: suspiciousFactors > 0,
        origin
    };
}

/**
 * Enhanced strict origin enforcement middleware with bot detection
 */
export const enhancedOriginEnforcement = (req: Request, res: Response, next: NextFunction) => {
    const origin = req.get("Origin") || "";
    const referer = req.get("Referer") || "";
    const userAgent = req.get("User-Agent") || "";
    const path = req.path;
    const ip = req.ip || req.connection.remoteAddress || '';

    const result = checkOriginSecurity(origin, referer, userAgent, path, ip);

    if (!result.allowed) {
        // Log with different severity based on suspicion level
        if (result.suspicious) {
            logger.error(`[SECURITY-THREAT] ${result.reason} - Origin: ${result.origin}, UA: ${userAgent.substring(0, 100)}, IP: ${ip}, Path: ${path}`);
        } else {
            logger.warning(`[CORS-STRICT] ${result.reason} - Origin: ${result.origin}, Path: ${path}`);
        }

        // Return 403 for unauthorized origins
        res.status(403).json({
            message: 'Origin not permitted',
            code: 'ORIGIN_NOT_ALLOWED'
        });
        return;
    }

    // Log bypass reasons in development
    if (process.env.NODE_ENV === 'development' && result.bypassReason) {
        logger.debug(`[CORS-BYPASS] ${result.bypassReason} - Origin: ${result.origin || 'none'}, Path: ${path}`);
    }

    // Log allowed origins in development
    if (process.env.NODE_ENV === 'development' && origin && !result.bypassReason) {
        logger.debug(`[CORS] Allowed origin: ${origin}`);
    }

    next();
};