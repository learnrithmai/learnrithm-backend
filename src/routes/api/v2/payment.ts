import { Router } from 'express';
import { polarWebhookHandler, getWebhookStatus } from '@/controllers/polar-webhook-controller';
import { asyncWrapper } from '@/middleware/asyncWrapper';
import { webhookSecurityMiddleware, polarSignatureVerification } from '@/middleware/webhookSecurity';
import express from 'express';

const router = Router();

/**
 * POST /api/v2/payment/polar/webhook
 * 🛡️ SECURED POLAR WEBHOOK ENDPOINT 🛡️
 * 
 * Security features enabled:
 * ✅ Bot and hacker detection
 * ✅ Malicious user agent blocking
 * ✅ Rate limiting (30 req/min per IP)
 * ✅ Suspicious IP filtering
 * ✅ Content type validation
 * ✅ Payload size limits
 * ✅ Optional signature verification
 * 
 * Balanced approach: Security + Functionality!
 */
router.post(
    '/polar/webhook',
    express.raw({ type: 'application/json', limit: '1mb' }), // Parse body first
    webhookSecurityMiddleware,                    // Security shield (now has access to raw body)
    polarSignatureVerification,                  // Optional signature verification
    asyncWrapper(polarWebhookHandler)
);

/**
 * GET /api/v2/payment/polar/status/:eventId
 * Get processing status of a webhook event (for debugging)
 */
router.get(
    '/polar/status/:eventId',
    asyncWrapper(getWebhookStatus)
);

/**
 * GET /api/v2/payment/polar/health
 * Simple health check for Polar payment integration
 */
router.get('/polar/health', (req, res) => {
    res.status(200).json({
        status: 'ok',
        service: 'polar-payments',
        mode: 'secured-mode',
        security: {
            botProtection: true,
            rateLimit: true,
            signatureVerification: !!process.env.POLAR_WEBHOOK_SECRET,
            payloadSizeLimit: '1MB',
            maliciousUABlocking: true
        },
        timestamp: new Date().toISOString(),
        message: 'Polar webhook integration is running securely! 🛡️🚀'
    });
});

/**
 * GET /api/v2/payment/security/status
 * Security status and statistics endpoint
 */
router.get('/security/status', (req, res) => {
    res.status(200).json({
        service: 'webhook-security',
        status: 'active',
        features: {
            maliciousUserAgentBlocking: 'enabled',
            suspiciousIPFiltering: 'enabled',
            rateLimiting: 'enabled (30 req/min per IP)',
            contentTypeValidation: 'enabled',
            payloadSizeLimit: 'enabled (1MB max)',
            signatureVerification: process.env.POLAR_WEBHOOK_SECRET ? 'enabled' : 'disabled',
            timestampValidation: 'enabled'
        },
        riskLevels: ['low', 'medium', 'high'],
        timestamp: new Date().toISOString(),
        message: 'Webhook security system operational �️'
    });
});

export default router;