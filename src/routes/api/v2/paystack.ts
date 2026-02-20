import { Router } from 'express';
import express from 'express';
import { paystackWebhookHandler } from '@/controllers/paystack-webhook-controller';
import { paystackSignatureVerification } from '@/middleware/paystackWebhookSecurity';
import { asyncWrapper } from '@/middleware/asyncWrapper';

const router = Router();

/**
 * POST /paystack/webhook
 *
 * Receives Paystack webhook events with HMAC-SHA512 signature verification.
 * express.raw() is used so the middleware can verify the signature against
 * the raw request body before JSON-parsing.
 */
router.post(
  '/webhook',
  express.raw({ type: 'application/json', limit: '1mb' }),
  paystackSignatureVerification,
  asyncWrapper(paystackWebhookHandler),
);

/**
 * GET /paystack/health
 */
router.get('/health', (_req, res) => {
  res.status(200).json({
    status: 'ok',
    service: 'paystack-payments',
    signatureVerification: !!process.env.PAYSTACK_SECRET_KEY,
    timestamp: new Date().toISOString(),
  });
});

export default router;
