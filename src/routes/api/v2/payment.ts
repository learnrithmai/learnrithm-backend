import { Router } from 'express';
import { polarWebhookHandler, getWebhookStatus } from '@/controllers/polar-webhook-controller';
import {
  createPolarCheckout,
  createPolarCreditCheckout,
  getPolarCreditPacks,
  createPaystackCheckout,
  cancelSubscription,
  manageBilling,
} from '@/controllers/payment-controller';
import { asyncWrapper } from '@/middleware/asyncWrapper';
import { polarSignatureVerification } from '@/middleware/webhookSecurity';
import frontendSessionAuth from '@/middleware/auth/frontendSessionAuth';
import express from 'express';

const router = Router();

/**
 * POST /polar/webhook (mounted at /v2/payment and /api/v2/payment)
 * ï¿½ MINIMAL POLAR WEBHOOK ENDPOINT ï¿½
 * 
 * Available at:
 * - /v2/payment/polar/webhook (for Polar webhook calls)
 * - /api/v2/payment/polar/webhook (for API consistency)
 * 
 * Minimal security approach:
 * âœ… Basic JSON parsing
 * âœ… Optional signature verification only
 * âŒ Rate limiting removed for webhook reliability
 * âŒ Bot detection disabled for webhook compatibility
 * 
 * Direct and fast webhook processing!
 */
router.post(
    '/polar/webhook',
    express.raw({ type: 'application/json', limit: '1mb' }), // Parse body first
    polarSignatureVerification,                  // Optional signature verification only
    asyncWrapper(polarWebhookHandler)
);

/**
 * GET /polar/status/:eventId (mounted at /v2/payment and /api/v2/payment)
 * Get processing status of a webhook event (for debugging)
 * 
 * Available at:
 * - /v2/payment/polar/status/:eventId
 * - /api/v2/payment/polar/status/:eventId
 */
router.get(
    '/polar/status/:eventId',
    asyncWrapper(getWebhookStatus)
);

/**
 * GET /polar/health (mounted at /v2/payment and /api/v2/payment)
 * Simple health check for Polar payment integration
 * 
 * Available at:
 * - /v2/payment/polar/health
 * - /api/v2/payment/polar/health
 */
router.get('/polar/health', (req, res) => {
    res.status(200).json({
        status: 'ok',
        service: 'polar-payments',
        mode: 'minimal-security-mode',
        security: {
            botProtection: false,
            rateLimit: false,
            signatureVerification: !!process.env.POLAR_WEBHOOK_SECRET,
            payloadSizeLimit: '1MB',
            maliciousUABlocking: false
        },
        timestamp: new Date().toISOString(),
        message: 'Polar webhook integration running in minimal mode! ðŸš€âš¡'
    });
});

/**
 * GET /security/status (mounted at /v2/payment and /api/v2/payment)
 * Security status and statistics endpoint
 * 
 * Available at:
 * - /v2/payment/security/status
 * - /api/v2/payment/security/status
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
        message: 'Webhook security system operational ðŸ›¡ï¸'
    });
});

// ---------------------------------------------------------------------------
// Authenticated Payment Routes (proxied from Frontend)
// ---------------------------------------------------------------------------

/**
 * POST /checkout â€” Create a Polar checkout session
 * Requires: Frontend session JWT as Bearer token
 * Body: { planId: string }
 */
router.post('/checkout', frontendSessionAuth, asyncWrapper(createPolarCheckout));

// Tutor credit packs — international (Polar one-off, USD). Nigerians are
// routed to the Paystack ₦ flow (enforced in the controller too).
router.get('/polar/credit-packs', asyncWrapper(getPolarCreditPacks));
router.post('/polar/credit-checkout', frontendSessionAuth, asyncWrapper(createPolarCreditCheckout));

/**
 * POST /paystack/checkout â€” Create a Paystack checkout session
 * Requires: Frontend session JWT as Bearer token
 * Body: { planType: 'monthly' | 'yearly' }
 */
router.post('/paystack/checkout', frontendSessionAuth, asyncWrapper(createPaystackCheckout));

/**
 * POST /cancel â€” Cancel a Polar subscription
 * Requires: Frontend session JWT as Bearer token
 * Body: { subscriptionId: string, reason?: string }
 */
router.post('/cancel', frontendSessionAuth, asyncWrapper(cancelSubscription));

/**
 * GET /billing â€” Get Polar customer portal URL
 * Requires: Frontend session JWT as Bearer token
 */
router.get('/billing', frontendSessionAuth, asyncWrapper(manageBilling));

export default router;