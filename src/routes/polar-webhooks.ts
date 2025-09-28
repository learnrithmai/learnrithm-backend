import { Router } from 'express';
import { polarWebhookHandler, getWebhookStatus } from '@/controllers/polar-webhook-controller';
import { polarWebhookMiddleware } from '@/middleware/polar-webhook-middleware';
import { webhookSecurityMiddleware } from '@/middleware/webhook-security';
import { asyncWrapper } from '@/middleware/asyncWrapper';

const router = Router();

/**
 * POST /webhooks/polar
 * Handle Polar webhook events
 * Uses security middleware, raw body parser and signature verification
 */
router.post(
    '/polar',
    ...webhookSecurityMiddleware,  // First: security and rate limiting (includes silent blacklist)
    ...polarWebhookMiddleware,     // Then: validation, parsing, and signature verification
    asyncWrapper(polarWebhookHandler)
);

/**
 * GET /webhooks/polar/status/:eventId
 * Get processing status of a webhook event (for debugging/admin)
 */
router.get(
    '/polar/status/:eventId',
    asyncWrapper(getWebhookStatus)
);

/**
 * GET /webhooks/polar/health
 * Simple health check endpoint for webhook monitoring
 */
router.get('/polar/health', (req, res) => {
    res.status(200).json({
        status: 'ok',
        service: 'polar-webhooks',
        timestamp: new Date().toISOString()
    });
});

export default router;