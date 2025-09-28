import { Router } from 'express';
import { polarWebhookHandler } from '@/controllers/polar-webhook-controller';
import { asyncWrapper } from '@/middleware/asyncWrapper';
import { webhookSecurityMiddleware, polarSignatureVerification } from '@/middleware/webhookSecurity';
import express from 'express';

const router = Router();

/**
 * POST /webhooks/polar
 * �️ SECURED POLAR WEBHOOK ENDPOINT �️
 * 
 * Security features enabled:
 * ✅ Bot and hacker detection
 * ✅ Malicious user agent blocking  
 * ✅ Rate limiting protection
 * ✅ Suspicious IP filtering
 * ✅ Content validation
 * ✅ Optional signature verification
 * 
 * Main endpoint that Polar will call - now with security shield!
 */
router.post(
    '/polar',
    express.raw({ type: 'application/json', limit: '1mb' }), // Parse body first
    webhookSecurityMiddleware,                    // Security shield (now has access to raw body)
    polarSignatureVerification,                  // Optional signature check
    asyncWrapper(polarWebhookHandler)
);

export default router;