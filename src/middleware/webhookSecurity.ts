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

// ---------------------------------------------------------------------------
// Polar — Standard Webhooks signature verification
// ---------------------------------------------------------------------------

/**
 * Request extended with the verbatim body captured by `polarRawBodyCapture`
 * BEFORE any JSON body parser consumed the stream. Signature verification
 * MUST run over these exact bytes: Polar signs the original wire bytes, and
 * re-serializing `req.body` is not guaranteed to reproduce them.
 */
interface RequestWithRawBody extends Request {
    rawBody?: Buffer;
}

/** Allowed clock skew for `webhook-timestamp` (Standard Webhooks: ±5 minutes). */
const POLAR_TIMESTAMP_TOLERANCE_SECONDS = 5 * 60;

/** Max bytes `polarRawBodyCapture` buffers (mirrors the route's 1mb limit). */
const POLAR_MAX_RAW_BODY_BYTES = 1024 * 1024; // 1MB

/**
 * Capture the raw request body BEFORE a body parser consumes the stream.
 *
 * Polar (Standard Webhooks) signs the exact request bytes, so verification
 * needs `req.rawBody`. Mount this ahead of the body parser for the webhook
 * path — e.g. in server.ts, BEFORE the global `express.json()`:
 *
 *   app.use('/v2/payment/polar/webhook', polarRawBodyCapture);
 *
 * The capture is content-type agnostic (raw chunk concat). When the content
 * type is JSON it also performs the parse itself and marks the request as
 * already-parsed (`req._body`, the flag body-parser uses), so the downstream
 * `express.json()`/`express.raw()` skip re-reading the now-consumed stream
 * and the controller still receives a parsed object in `req.body`.
 */
export const polarRawBodyCapture = (req: Request, res: Response, next: NextFunction): void => {
    // If a body parser already ran (or the stream already ended) there is
    // nothing left to capture — warn instead of hanging or clobbering.
    if ((req as { _body?: boolean })._body || req.readableEnded) {
        logger.warning(
            '[POLAR-WEBHOOK] polarRawBodyCapture mounted AFTER the body was already consumed — ' +
            'raw bytes unavailable. Mount it BEFORE express.json()/express.raw() on the webhook path.',
        );
        return next();
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    req.on('data', (chunk: Buffer) => {
        totalBytes += chunk.length;
        if (totalBytes <= POLAR_MAX_RAW_BODY_BYTES) {
            chunks.push(chunk);
        }
    });

    req.on('error', (err: Error) => {
        if (settled || res.headersSent) return;
        settled = true;
        logger.error('[POLAR-WEBHOOK] raw-body capture stream error:', err.message);
        res.status(400).json({
            error: 'Bad Request',
            message: 'Failed to read webhook body',
            code: 'RAW_BODY_READ_ERROR',
            timestamp: new Date().toISOString(),
        });
    });

    req.on('end', () => {
        if (settled) return;
        settled = true;

        if (totalBytes > POLAR_MAX_RAW_BODY_BYTES) {
            res.status(413).json({
                error: 'Payload Too Large',
                message: `Webhook body exceeds ${POLAR_MAX_RAW_BODY_BYTES} bytes`,
                code: 'PAYLOAD_TOO_LARGE',
                timestamp: new Date().toISOString(),
            });
            return;
        }

        const rawBody = Buffer.concat(chunks);
        (req as RequestWithRawBody).rawBody = rawBody;

        const contentType = req.get('Content-Type') || '';
        if (contentType.includes('json')) {
            let parsed: unknown = {};
            if (rawBody.length > 0) {
                try {
                    parsed = JSON.parse(rawBody.toString('utf8'));
                } catch (parseError) {
                    logger.warning('[POLAR-WEBHOOK] raw body is not valid JSON:', String(parseError));
                    res.status(400).json({
                        error: 'Bad Request',
                        message: 'Invalid JSON body',
                        code: 'INVALID_JSON',
                        timestamp: new Date().toISOString(),
                    });
                    return;
                }
            }
            req.body = parsed;
            // Mark as parsed so downstream express.json()/express.raw() skip
            // re-reading the (now consumed) stream.
            (req as { _body?: boolean })._body = true;
        }

        next();
    });
};

/**
 * Derive the possible HMAC key bytes from a Polar webhook secret.
 *
 * Polar (as shipped — see polarsource/polar#13519) uses the LITERAL secret
 * string bytes as the HMAC key: their backend base64-encodes the dashboard
 * secret before handing it to the standard-webhooks signer, which strips the
 * prefix and base64-decodes it right back. The first candidate covers that.
 * The remaining candidates keep us compatible with spec-compliant
 * `whsec_<base64>` / `polar_whs_<base64>` secrets should the format change.
 * Every candidate is a pure function of the configured secret, so accepting
 * a match under any of them does not weaken verification.
 */
function polarHmacKeyCandidates(secret: string): Buffer[] {
    const candidates: Buffer[] = [];
    const push = (key: Buffer): void => {
        if (key.length > 0 && !candidates.some(existing => existing.equals(key))) {
            candidates.push(key);
        }
    };

    // Polar's actual derivation: the full literal secret string, utf8 bytes.
    push(Buffer.from(secret, 'utf8'));

    const stripped = secret.replace(/^(whsec_|polar_whs_)/, '');
    if (stripped !== secret) {
        push(Buffer.from(stripped, 'utf8'));
        if (/^[A-Za-z0-9+/_=-]+$/.test(stripped)) {
            push(Buffer.from(stripped, 'base64'));
        }
    }
    return candidates;
}

/**
 * Parse a Standard Webhooks `webhook-signature` header:
 * `v1,<base64>` entries, space-separated when rotating secrets.
 */
function parseWebhookSignatures(header: string): string[] {
    return header
        .split(/\s+/)
        .map(candidate => candidate.replace(/^v1,/, ''))
        .filter(candidate => candidate.length > 0);
}

/** Constant-time string comparison (compares the base64 ASCII directly). */
function timingSafeEqualStrings(a: string, b: string): boolean {
    const bufferA = Buffer.from(a, 'utf8');
    const bufferB = Buffer.from(b, 'utf8');
    return bufferA.length === bufferB.length && crypto.timingSafeEqual(bufferA, bufferB);
}

/** HMAC-SHA256 over `${webhook-id}.${webhook-timestamp}.${payload}` → base64. */
function polarExpectedSignature(key: Buffer, webhookId: string, timestamp: string, payload: Buffer): string {
    return crypto
        .createHmac('sha256', key)
        // Both separators are required: `id`.`timestamp`.`body`. The previous
        // version dropped the second dot — verified signatures from Polar's
        // real signer would have failed with 401 in production.
        .update(Buffer.concat([Buffer.from(`${webhookId}.${timestamp}.`, 'utf8'), payload]))
        .digest('base64');
}

/**
 * Polar signature verification (Standard Webhooks).
 *
 * Reads the three Standard Webhooks headers — `webhook-id`,
 * `webhook-timestamp`, `webhook-signature` — and verifies:
 *
 *   signature = base64(HMAC-SHA256(key, `${webhook-id}.${webhook-timestamp}.${rawBody}`))
 *
 * over the VERBATIM request body (`req.rawBody`, captured by
 * `polarRawBodyCapture`) with a ±5 minute timestamp window. There is NO
 * IP-trust bypass: source IPs are trivially spoofable behind proxies and a
 * signature is the only real proof of origin.
 *
 * Behaviour matrix (fail closed everywhere except explicit dev conveniences):
 *   - secret missing            → development: loud warning + allow; else 503
 *   - any signature header missing → development: warning + allow; else 401
 *   - raw body not captured     → development: warning + allow; production: 401
 *   - bad signature / stale timestamp → 401 in EVERY environment (whenever
 *     the raw bytes are available, verification is authoritative)
 */
export const polarSignatureVerification = (req: Request, res: Response, next: NextFunction): void => {
    const requestId = crypto.randomBytes(8).toString('hex');
    const respond = (status: number, code: string, message: string): void => {
        res.status(status).json({
            error: status === 503 ? 'Service Unavailable' : 'Unauthorized',
            message,
            code,
            requestId,
            timestamp: new Date().toISOString(),
        });
    };

    try {
        // Read env dynamically (process.env first so ops/tests can override;
        // falls back to the validated ENV snapshot — identical at runtime).
        const webhookSecret = process.env.POLAR_WEBHOOK_SECRET ?? ENV.POLAR_WEBHOOK_SECRET;
        const nodeEnv = process.env.NODE_ENV ?? ENV.NODE_ENV;
        const isDevelopment = nodeEnv === 'development';

        if (!webhookSecret) {
            if (isDevelopment) {
                logger.warning(
                    `[WEBHOOK-${requestId}] POLAR_WEBHOOK_SECRET is NOT configured — accepting UNSIGNED Polar webhook. ` +
                    'Development-only allowance: set the secret before deploying or every production webhook will be rejected with 503.',
                );
                return next();
            }
            logger.error(`[WEBHOOK-${requestId}] POLAR_WEBHOOK_SECRET is not configured — rejecting Polar webhook with 503`);
            respond(503, 'SECRET_NOT_CONFIGURED', 'Webhook secret not configured');
            return;
        }

        const webhookId = req.get('webhook-id');
        const webhookTimestamp = req.get('webhook-timestamp');
        const webhookSignature = req.get('webhook-signature');

        if (!webhookId || !webhookTimestamp || !webhookSignature) {
            if (isDevelopment) {
                logger.warning(
                    `[WEBHOOK-${requestId}] Missing Standard Webhooks headers (webhook-id/webhook-timestamp/webhook-signature) ` +
                    '— accepting unsigned request (development only)',
                );
                return next();
            }
            logger.warning(`[WEBHOOK-${requestId}] Missing Polar signature headers — rejecting`);
            respond(401, 'MISSING_SIGNATURE_HEADERS', 'Missing webhook signature headers');
            return;
        }

        // The exact bytes Polar signed: prefer the captured raw body. Without
        // it, production fails closed (a re-serialized body cannot prove the
        // signature matched what was actually sent).
        const capturedRawBody = (req as RequestWithRawBody).rawBody;
        if (!capturedRawBody || capturedRawBody.length === 0) {
            if (!isDevelopment) {
                logger.error(
                    `[WEBHOOK-${requestId}] Raw body not captured — cannot verify Polar signature. ` +
                    'Mount polarRawBodyCapture BEFORE the JSON body parser on the webhook path ' +
                    '(app.use(\'/v2/payment/polar/webhook\', polarRawBodyCapture) above app.use(express.json(...)) in server.ts).',
                );
                respond(401, 'RAW_BODY_UNAVAILABLE', 'Raw body unavailable for signature verification');
                return;
            }

            // Development fallback: re-serialize the parsed body and verify
            // best-effort. JSON.stringify(req.body) is NOT the signed content
            // (key order/whitespace/escapes can differ), so a mismatch here is
            // not proof of tampering — warn loudly and allow.
            const body = req.body;
            const bodyIsUsable = typeof body === 'object' && body !== null && Object.keys(body as object).length > 0;
            if (bodyIsUsable) {
                const fallbackPayload = Buffer.from(JSON.stringify(body), 'utf8');
                const fallbackValid = polarHmacKeyCandidates(webhookSecret).some(key =>
                    parseWebhookSignatures(webhookSignature).some(received =>
                        timingSafeEqualStrings(received, polarExpectedSignature(key, webhookId, webhookTimestamp, fallbackPayload)),
                    ),
                );
                logger.warning(
                    `[WEBHOOK-${requestId}] Raw body not captured — fallback verification over JSON.stringify(req.body) ` +
                    `${fallbackValid ? 'PASSED' : 'failed (bytes differ from what Polar signed; not treated as tampering in development)'}. ` +
                    'Mount polarRawBodyCapture before the JSON body parser for real verification.',
                );
            } else {
                logger.warning(
                    `[WEBHOOK-${requestId}] Raw body not captured and parsed body is empty — allowing (development only)`,
                );
            }
            return next();
        }

        // Raw bytes available → verification is authoritative in EVERY environment.
        const timestampSeconds = Number.parseInt(webhookTimestamp, 10);
        if (!Number.isFinite(timestampSeconds)) {
            logger.error(`[WEBHOOK-${requestId}] Invalid webhook-timestamp format: ${webhookTimestamp}`);
            respond(401, 'INVALID_TIMESTAMP', 'Invalid webhook timestamp');
            return;
        }

        const skewSeconds = Math.abs(Math.floor(Date.now() / 1000) - timestampSeconds);
        if (skewSeconds > POLAR_TIMESTAMP_TOLERANCE_SECONDS) {
            logger.warning(
                `[WEBHOOK-${requestId}] Polar webhook timestamp outside ±${POLAR_TIMESTAMP_TOLERANCE_SECONDS}s window: ` +
                `${webhookTimestamp} (skew ${skewSeconds}s) — possible replay`,
            );
            respond(401, 'TIMESTAMP_OUT_OF_WINDOW', 'Webhook timestamp outside allowed window');
            return;
        }

        const receivedSignatures = parseWebhookSignatures(webhookSignature);
        const signatureValid = polarHmacKeyCandidates(webhookSecret).some(key =>
            receivedSignatures.some(received =>
                timingSafeEqualStrings(received, polarExpectedSignature(key, webhookId, webhookTimestamp, capturedRawBody)),
            ),
        );

        if (!signatureValid) {
            logger.error(
                `[WEBHOOK-${requestId}] Invalid Polar signature (webhook-id=${webhookId.substring(0, 8)}…, ` +
                `${receivedSignatures.length} signature(s) in header)`,
            );
            respond(401, 'INVALID_SIGNATURE', 'Invalid webhook signature');
            return;
        }

        // Signature + timestamp verified
        next();

    } catch (error) {
        logger.error(`[WEBHOOK-${requestId}] Polar signature verification error:`, String(error));
        res.status(500).json({
            error: 'Internal Server Error',
            message: 'Signature verification failed',
            code: 'SIGNATURE_VERIFICATION_ERROR',
            requestId,
            timestamp: new Date().toISOString(),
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