import { Request, Response, NextFunction } from 'express';
import express from 'express';
import crypto from 'crypto';
import { ENV } from '@/validations/envSchema';
import log from '@/utils/chalkLogger';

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
            log.warn('Missing Polar-Webhook-Signature header');
            res.status(401).json({ error: 'Missing webhook signature' });
            return;
        }

        if (!webhookSecret) {
            log.error('POLAR_WEBHOOK_SECRET environment variable is not configured');
            res.status(500).json({ error: 'Webhook secret not configured' });
            return;
        }

        // Get the raw body (should be Buffer from rawBodyParser middleware)
        const payload = req.rawBody || Buffer.from(JSON.stringify(req.body));

        if (!payload) {
            log.warn('No payload found in webhook request');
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
            log.warn('Invalid webhook signature from Polar');
            res.status(401).json({ error: 'Invalid webhook signature' });
            return;
        }

        log.debug('Polar webhook signature verified successfully');
        next();

    } catch (error) {
        log.error('Error verifying Polar webhook signature:', error);
        res.status(500).json({ error: 'Signature verification failed' });
    }
}

/**
 * Combined middleware stack for Polar webhooks
 * Handles raw body parsing and signature verification
 */
export const polarWebhookMiddleware = [
    rawBodyParser,
    (req: PolarWebhookRequest, _res: Response, next: NextFunction) => {
        // Store raw body for signature verification
        if (Buffer.isBuffer(req.body)) {
            req.rawBody = req.body;
            // Parse JSON for easier handling in controllers
            try {
                req.body = JSON.parse(req.body.toString());
            } catch (error) {
                log.error('Failed to parse webhook JSON body:', error);
            }
        }
        next();
    },
    verifyPolarSignature
];