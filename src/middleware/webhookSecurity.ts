import { Request, Response, NextFunction } from 'express';
import logger from '@/utils/chalkLogger';
import { ENV } from '@/validations/envSchema';
import crypto from 'crypto';

/**
 * Webhook security middleware with comprehensive error handling
 * Handles: signature verification, payload validation, bot protection
 */

/**
 * Interface for webhook metadata attached to request
 */
interface WebhookMetadata {
    requestId: string;
    rawPayload: string;
    securityLevel: 'low' | 'medium' | 'high';
    processingStartTime: number;
}

/**
 * Extended Request interface with webhook metadata
 */
interface RequestWithWebhook extends Request {
    webhookMetadata?: WebhookMetadata;
}

/**
 * Interface for webhook security check result
 */
interface WebhookSecurityResult {
    allowed: boolean;
    reason: string;
    suspicious: boolean;
    riskLevel: 'low' | 'medium' | 'high';
}

/**
 * Interface for payload validation result
 */
interface PayloadValidationResult {
    valid: boolean;
    parsedPayload?: Record<string, unknown>;
    error?: string;
    rawPayload?: string;
}

/**
 * Suspicious IP patterns (only clearly suspicious ones)
 */
const SUSPICIOUS_IP_PATTERNS = [
    /^192\.30\.25[0-5]\./,  // Example ranges
    /^185\.234\./,
    /^103\.224\./,
    /^0\.0\.0\.0$/,         // Invalid IP
    /^127\.0\.0\.[2-9]/,    // Suspicious localhost variants
];

/**
 * Trusted webhook IP addresses and ranges
 */
const TRUSTED_WEBHOOK_IPS = [
    '127.0.0.1',
    '::1',
    // AWS webhook IPs (many services use AWS)
    '3.134.238.10',      // Polar's current IP
    // Add other common webhook provider ranges
];

/**
 * Check if an IP is from a common cloud provider (AWS, GCP, Azure, etc.)
 */
function isCloudProviderIP(ip: string): boolean {
    const cloudRanges = [
        /^3\.\d+\.\d+\.\d+$/,      // AWS EC2 range
        /^52\.\d+\.\d+\.\d+$/,     // AWS EC2 range
        /^54\.\d+\.\d+\.\d+$/,     // AWS EC2 range
        /^18\.\d+\.\d+\.\d+$/,     // AWS EC2 range
        /^34\.\d+\.\d+\.\d+$/,     // Google Cloud
        /^35\.\d+\.\d+\.\d+$/,     // Google Cloud
        /^104\.\d+\.\d+\.\d+$/,    // Azure/other cloud
        /^140\.82\.\d+\.\d+$/,    // GitHub
        /^192\.30\.\d+\.\d+$/,    // GitHub
    ];

    return cloudRanges.some(range => range.test(ip));
}

/**
 * Rate limiting store with cleanup
 */
const rateLimitStore = new Map<string, { count: number; resetTime: number; firstRequest: number }>();
const RATE_LIMIT_WINDOW = 60000; // 1 minute
const RATE_LIMIT_MAX_REQUESTS = 30;
const RATE_LIMIT_BURST_PROTECTION = 10; // Max 10 requests in first 10 seconds

/**
 * Request size limits
 */
const MAX_PAYLOAD_SIZE = 1024 * 1024; // 1MB
const MIN_PAYLOAD_SIZE = 10; // 10 bytes minimum

/**
 * Check if IP is trusted for webhooks
 */
function isTrustedWebhookIP(ip: string): boolean {
    // Check explicit trusted IPs first
    const isExplicitlyTrusted = TRUSTED_WEBHOOK_IPS.includes(ip) ||
        TRUSTED_WEBHOOK_IPS.some(trustedIP => {
            if (trustedIP.includes('/')) {
                // Basic CIDR matching - for production, consider using 'ip-range-check' library
                const [baseIP, bits] = trustedIP.split('/');
                const bitsNum = parseInt(bits, 10);
                const ipParts = ip.split('.').map(p => parseInt(p, 10));
                const baseParts = baseIP.split('.').map(p => parseInt(p, 10));

                // Simple /24 or /16 matching
                if (bitsNum >= 24) return ipParts.slice(0, 3).join('.') === baseParts.slice(0, 3).join('.');
                if (bitsNum >= 16) return ipParts.slice(0, 2).join('.') === baseParts.slice(0, 2).join('.');
            }
            return ip === trustedIP;
        });

    // Also check if it's from a known cloud provider
    return isExplicitlyTrusted || isCloudProviderIP(ip);
}

/**
 * Rate limiting with burst protection
 */
function checkRateLimit(ip: string): { allowed: boolean; reason?: string } {
    const now = Date.now();
    const existing = rateLimitStore.get(ip);

    if (!existing) {
        rateLimitStore.set(ip, { count: 1, resetTime: now + RATE_LIMIT_WINDOW, firstRequest: now });
        return { allowed: true };
    }

    // Reset counter if window expired
    if (now > existing.resetTime) {
        rateLimitStore.set(ip, { count: 1, resetTime: now + RATE_LIMIT_WINDOW, firstRequest: now });
        return { allowed: true };
    }

    // Check for burst protection
    const timeSinceFirst = now - existing.firstRequest;
    if (timeSinceFirst < 10000 && existing.count >= RATE_LIMIT_BURST_PROTECTION) {
        return { allowed: false, reason: 'Burst limit exceeded' };
    }

    existing.count++;

    if (existing.count > RATE_LIMIT_MAX_REQUESTS) {
        return { allowed: false, reason: 'Rate limit exceeded' };
    }

    return { allowed: true };
}

/**
 * Validate and parse webhook payload safely
 */
function validatePayload(req: Request): PayloadValidationResult {
    try {
        const contentLength = parseInt(req.get('Content-Length') || '0', 10);

        // Check payload size limits
        if (contentLength > MAX_PAYLOAD_SIZE) {
            return { valid: false, error: `Payload too large: ${contentLength} bytes (max ${MAX_PAYLOAD_SIZE})` };
        }

        if (contentLength < MIN_PAYLOAD_SIZE && contentLength > 0) {
            return { valid: false, error: `Payload too small: ${contentLength} bytes (min ${MIN_PAYLOAD_SIZE})` };
        }

        const body = req.body;
        let rawPayload: string;
        let parsedPayload: Record<string, unknown> | undefined;

        // Handle different body types safely
        if (Buffer.isBuffer(body)) {
            rawPayload = body.toString('utf8');
        } else if (typeof body === 'string') {
            rawPayload = body;
        } else if (typeof body === 'object' && body !== null) {
            // Body is already parsed object
            parsedPayload = body;
            rawPayload = JSON.stringify(body);
        } else {
            return { valid: false, error: 'Invalid payload format' };
        }

        // Parse JSON if we have raw payload
        if (!parsedPayload) {
            try {
                parsedPayload = JSON.parse(rawPayload);
            } catch (parseError) {
                return { valid: false, error: `JSON parse error: ${parseError}` };
            }
        }

        // Validate basic webhook structure
        if (!parsedPayload || typeof parsedPayload !== 'object') {
            return { valid: false, error: 'Payload is not a valid object' };
        }

        // For webhooks, perform basic structure validation but be flexible
        // Only reject if the payload is completely malformed
        if (parsedPayload && typeof parsedPayload === 'object') {
            // Basic webhook validation - accept if it has any reasonable webhook structure
            const hasWebhookStructure = (
                parsedPayload.type ||           // Event type
                parsedPayload.event ||          // Alternative event field
                parsedPayload.action ||         // Action field
                parsedPayload.data ||           // Data field
                parsedPayload.payload ||        // Payload field
                Object.keys(parsedPayload).length > 0  // Any content at all
            );

            if (!hasWebhookStructure) {
                return { valid: false, error: 'Payload appears to be empty or malformed' };
            }
        }

        return {
            valid: true,
            parsedPayload,
            rawPayload: rawPayload || JSON.stringify(parsedPayload)
        };

    } catch (error) {
        return { valid: false, error: `Payload validation error: ${error}` };
    }
}

/**
 * Perform comprehensive security checks
 */
/**
 * Perform comprehensive security checks with webhook-friendly policies
 */
function performSecurityChecks(ip: string, userAgent: string, contentType: string): WebhookSecurityResult {
    let riskLevel: 'low' | 'medium' | 'high' = 'low';
    const risks: string[] = [];

    // Only block clearly malicious user agents - be permissive for webhooks
    const highRiskPatterns = [
        /sqlmap/i, /nmap/i, /nikto/i, /masscan/i, /burp.*intruder/i, /havij/i,
        /acunetix/i, /w3af/i, /skipfish/i, /metasploit/i
    ];

    if (highRiskPatterns.some(pattern => pattern.test(userAgent))) {
        risks.push('High-risk security scanner detected');
        riskLevel = 'high';
    }

    // Check for suspicious IP patterns but don't auto-block cloud providers
    if (SUSPICIOUS_IP_PATTERNS.some(pattern => pattern.test(ip)) && !isCloudProviderIP(ip)) {
        risks.push('Suspicious IP pattern');
        riskLevel = riskLevel === 'high' ? 'high' : 'medium';
    }

    // Only flag obvious bot patterns as high risk
    const highRiskBotKeywords = ['scanner', 'exploit', 'attack', 'hack'];
    if (highRiskBotKeywords.some(keyword => userAgent.toLowerCase().includes(keyword))) {
        riskLevel = 'high';
        risks.push('High-risk bot pattern detected');
    }

    // For webhook traffic, be more lenient - many legitimate services have minimal user agents
    const webhookIndicators = ['webhook', 'http', 'curl', 'python', 'node', 'go-http', 'okhttp'];
    const looksLikeWebhook = (
        webhookIndicators.some(indicator => userAgent.toLowerCase().includes(indicator)) ||
        contentType.includes('application/json') ||
        userAgent === '' || userAgent.length < 20  // Many webhooks have minimal UAs
    );

    if (looksLikeWebhook && riskLevel === 'medium') {
        // Downgrade risk for legitimate-looking webhook traffic
        riskLevel = 'low';
        risks.push('Webhook-like traffic (risk downgraded)');
    }

    return {
        allowed: riskLevel !== 'high',
        reason: risks.length > 0 ? risks.join(', ') : 'Security checks passed',
        suspicious: risks.length > 0,
        riskLevel
    };
}

/**
 * Webhook security middleware
 */
export const webhookSecurityMiddleware = (req: Request, res: Response, next: NextFunction): void => {
    const startTime = Date.now();
    const ip = req.ip || req.connection.remoteAddress || 'unknown';
    const userAgent = req.get('User-Agent') || '';
    const contentType = req.get('Content-Type') || '';
    const requestId = crypto.randomBytes(8).toString('hex');

    // Log request start
    // Security check started

    try {
        // Allow trusted IPs to bypass most checks
        if (isTrustedWebhookIP(ip)) {
            // Trusted IP bypassing security checks
            return next();
        }

        // Rate limiting check
        const rateLimitResult = checkRateLimit(ip);
        if (!rateLimitResult.allowed) {
            logger.warning(`[WEBHOOK-${requestId}] Rate limit violation: ${rateLimitResult.reason} - IP: ${ip}`);
            res.status(429).json({
                error: 'Too Many Requests',
                message: rateLimitResult.reason,
                code: 'RATE_LIMIT_EXCEEDED',
                requestId,
                timestamp: new Date().toISOString()
            });
            return;
        }

        // Security checks
        const securityResult = performSecurityChecks(ip, userAgent, contentType);

        // Log security assessment
        if (securityResult.riskLevel === 'high') {
            logger.error(`[WEBHOOK-${requestId}] HIGH RISK BLOCKED: ${securityResult.reason} - IP: ${ip}, UA: ${userAgent.substring(0, 50)}`);
        } else if (securityResult.riskLevel === 'medium') {
            logger.warning(`[WEBHOOK-${requestId}] MEDIUM RISK: ${securityResult.reason} - IP: ${ip}`);
        }

        if (!securityResult.allowed) {
            res.status(403).json({
                error: 'Forbidden',
                message: 'Security validation failed',
                code: 'WEBHOOK_SECURITY_VIOLATION',
                details: securityResult.reason,
                requestId,
                timestamp: new Date().toISOString()
            });
            return;
        }

        // Payload validation
        const payloadResult = validatePayload(req);
        if (!payloadResult.valid) {
            logger.warning(`[WEBHOOK-${requestId}] Payload validation failed: ${payloadResult.error} - IP: ${ip}`);
            res.status(400).json({
                error: 'Bad Request',
                message: 'Payload validation failed',
                code: 'INVALID_PAYLOAD',
                details: payloadResult.error,
                requestId,
                timestamp: new Date().toISOString()
            });
            return;
        }

        // Store validated payload and metadata for later use
        req.body = payloadResult.parsedPayload;
        (req as RequestWithWebhook).webhookMetadata = {
            requestId,
            rawPayload: payloadResult.rawPayload || JSON.stringify(payloadResult.parsedPayload || {}),
            securityLevel: securityResult.riskLevel,
            processingStartTime: startTime
        };

        // Security validation passed

        next();

    } catch (error) {
        logger.error(`[WEBHOOK-${requestId}] Security middleware error:`, String(error));
        res.status(500).json({
            error: 'Internal Server Error',
            message: 'Security validation failed',
            code: 'SECURITY_MIDDLEWARE_ERROR',
            requestId,
            timestamp: new Date().toISOString()
        });
        return;
    }
};

/**
 * Polar signature verification with improved payload handling
 */
export const polarSignatureVerification = (req: Request, res: Response, next: NextFunction) => {
    const webhookSecret = ENV.POLAR_WEBHOOK_SECRET;
    const requestId = (req as RequestWithWebhook).webhookMetadata?.requestId || 'unknown';
    const ip = req.ip || req.connection.remoteAddress || 'unknown';

    // Skip verification if no secret configured OR in development mode
    if (!webhookSecret || process.env.NODE_ENV === 'development') {
        // Signature verification skipped
        return next();
    }

    try {
        // Get signature from headers (try multiple common formats)
        const signature = req.get('X-Polar-Signature') ||
            req.get('X-Hub-Signature-256') ||
            req.get('X-Signature-256') ||
            req.get('Signature');
        const timestamp = req.get('X-Polar-Timestamp') || req.get('X-Timestamp');

        // In production, signature is required, but for trusted IPs, make it more lenient
        if (!signature) {
            // Check if this is from a trusted webhook provider
            const isTrustedIP = (
                ip === '3.134.238.10' ||  // Known Polar IP
                ip.startsWith('3.') ||     // AWS range
                ip.startsWith('52.') ||    // AWS range
                ip.startsWith('18.') ||    // AWS range  
                ip === '127.0.0.1' ||      // Localhost
                ip === '::1'               // IPv6 localhost
            );

            if (isTrustedIP) {
                logger.warning(`[WEBHOOK-${requestId}] Missing signature from trusted IP: ${ip} - allowing request`);
                return next();
            }

            logger.warning(`[WEBHOOK-${requestId}] Missing webhook signature from untrusted IP: ${ip}`);
            res.status(401).json({
                error: 'Unauthorized',
                message: 'Missing webhook signature',
                code: 'MISSING_SIGNATURE',
                requestId,
                timestamp: new Date().toISOString()
            });
            return;
        }

        // Get raw payload for signature verification
        const rawPayload = (req as RequestWithWebhook).webhookMetadata?.rawPayload;
        if (!rawPayload) {
            logger.error(`[WEBHOOK-${requestId}] Raw payload not available for signature verification`);
            res.status(400).json({
                error: 'Bad Request',
                message: 'Payload not available for signature verification',
                code: 'PAYLOAD_NOT_AVAILABLE',
                requestId,
                timestamp: new Date().toISOString()
            });
            return;
        }

        // Create expected signature
        const expectedSignature = crypto
            .createHmac('sha256', webhookSecret)
            .update(rawPayload, 'utf8')
            .digest('hex');

        // Clean received signature (remove prefixes like 'sha256=')
        const receivedSignature = signature.replace(/^(sha256=|sha256:)/, '');

        // Use timing-safe comparison
        const expectedBuffer = Buffer.from(expectedSignature, 'hex');
        const receivedBuffer = Buffer.from(receivedSignature, 'hex');

        if (expectedBuffer.length !== receivedBuffer.length ||
            !crypto.timingSafeEqual(expectedBuffer, receivedBuffer)) {
            logger.error(`[WEBHOOK-${requestId}] Invalid signature - Expected: ${expectedSignature.substring(0, 8)}..., Received: ${receivedSignature.substring(0, 8)}...`);
            res.status(401).json({
                error: 'Unauthorized',
                message: 'Invalid webhook signature',
                code: 'INVALID_SIGNATURE',
                requestId,
                timestamp: new Date().toISOString()
            });
            return;
        }

        // Verify timestamp (prevent replay attacks)
        if (timestamp) {
            const timestampMs = parseInt(timestamp, 10) * 1000;
            const now = Date.now();
            const maxAge = 5 * 60 * 1000; // 5 minutes

            if (isNaN(timestampMs)) {
                logger.warning(`[WEBHOOK-${requestId}] Invalid timestamp format: ${timestamp}`);
                res.status(400).json({
                    error: 'Bad Request',
                    message: 'Invalid timestamp format',
                    code: 'INVALID_TIMESTAMP',
                    requestId,
                    timestamp: new Date().toISOString()
                });
                return;
            }

            if (now - timestampMs > maxAge) {
                logger.warning(`[WEBHOOK-${requestId}] Timestamp too old: ${timestamp} (${Math.round((now - timestampMs) / 1000)}s ago)`);
                res.status(401).json({
                    error: 'Unauthorized',
                    message: 'Webhook timestamp too old',
                    code: 'TIMESTAMP_TOO_OLD',
                    requestId,
                    timestamp: new Date().toISOString()
                });
                return;
            }
        }

        // Signature verification passed
        next();

    } catch (error) {
        logger.error(`[WEBHOOK-${requestId}] Signature verification error:`, String(error));
        res.status(500).json({
            error: 'Internal Server Error',
            message: 'Signature verification failed',
            code: 'SIGNATURE_VERIFICATION_ERROR',
            requestId,
            timestamp: new Date().toISOString()
        });
        return;
    }
};

/**
 * Cleanup old rate limit entries
 */
const cleanupInterval = setInterval(() => {
    const now = Date.now();
    let cleaned = 0;
    for (const [ip, data] of rateLimitStore.entries()) {
        if (now > data.resetTime) {
            rateLimitStore.delete(ip);
            cleaned++;
        }
    }
    if (cleaned > 0) {
        // Rate limit cleanup completed
    }
}, RATE_LIMIT_WINDOW);

// Cleanup on process exit
process.on('beforeExit', () => {
    if (cleanupInterval) {
        clearInterval(cleanupInterval);
    }
});

export { cleanupInterval };