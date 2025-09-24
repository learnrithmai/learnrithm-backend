import { Router } from 'express';
import { polarWebhookHandler, getWebhookStatus } from '@/controllers/polar-webhook-controller';
import { polarWebhookMiddleware } from '@/middleware/polar-webhook-middleware';
import { asyncWrapper } from '@/middleware/asyncWrapper';

const router = Router();

/**
 * POST /webhooks/polar
 * Handle Polar webhook events
 * Uses raw body parser and signature verification middleware
 */
router.post(
    '/polar',
    ...polarWebhookMiddleware,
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

export default router;