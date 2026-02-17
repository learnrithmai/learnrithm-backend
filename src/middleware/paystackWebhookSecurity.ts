import { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import logger from '@/utils/chalkLogger';
import { ENV } from '@/validations/envSchema';

/**
 * Express middleware that verifies Paystack webhook HMAC-SHA512 signatures.
 *
 * Paystack sends the signature in the `x-paystack-signature` header.
 * The body must be read as raw text for accurate verification — this
 * middleware expects `express.raw({ type: 'application/json' })` to have
 * been applied before it in the middleware chain.
 */
export const paystackSignatureVerification = (
  req: Request,
  res: Response,
  next: NextFunction,
): void => {
  const requestId = crypto.randomBytes(8).toString('hex');

  try {
    const secret = ENV.PAYSTACK_SECRET_KEY;

    // In development, skip signature verification if no secret is configured
    if (!secret && process.env.NODE_ENV === 'development') {
      logger.warning(
        `[PAYSTACK-${requestId}] No PAYSTACK_SECRET_KEY — skipping signature verification (dev mode)`,
      );
      return next();
    }

    if (!secret) {
      logger.error(
        `[PAYSTACK-${requestId}] PAYSTACK_SECRET_KEY is not set — rejecting webhook`,
      );
      res.status(500).json({
        error: 'Internal Server Error',
        message: 'Webhook secret not configured',
        code: 'WEBHOOK_SECRET_MISSING',
        requestId,
        timestamp: new Date().toISOString(),
      });
      return;
    }

    const signature = req.headers['x-paystack-signature'] as string | undefined;

    if (!signature) {
      logger.warning(
        `[PAYSTACK-${requestId}] Missing x-paystack-signature header`,
      );
      res.status(400).json({
        error: 'Bad Request',
        message: 'Missing signature header',
        code: 'MISSING_SIGNATURE',
        requestId,
        timestamp: new Date().toISOString(),
      });
      return;
    }

    // Get the raw body — express.raw() stores it as a Buffer
    let rawBody: string;
    if (Buffer.isBuffer(req.body)) {
      rawBody = req.body.toString('utf8');
    } else if (typeof req.body === 'string') {
      rawBody = req.body;
    } else {
      rawBody = JSON.stringify(req.body);
    }

    const expectedSignature = crypto
      .createHmac('sha512', secret)
      .update(rawBody)
      .digest('hex');

    const expectedBuffer = Buffer.from(expectedSignature, 'hex');
    const receivedBuffer = Buffer.from(signature, 'hex');

    if (
      expectedBuffer.length !== receivedBuffer.length ||
      !crypto.timingSafeEqual(expectedBuffer, receivedBuffer)
    ) {
      logger.error(
        `[PAYSTACK-${requestId}] Invalid webhook signature — expected: ${expectedSignature.substring(0, 12)}…, received: ${signature.substring(0, 12)}…`,
      );
      res.status(401).json({
        error: 'Unauthorized',
        message: 'Invalid webhook signature',
        code: 'INVALID_SIGNATURE',
        requestId,
        timestamp: new Date().toISOString(),
      });
      return;
    }

    // Signature is valid — parse the body for downstream handlers
    if (Buffer.isBuffer(req.body)) {
      req.body = JSON.parse(rawBody);
    }

    logger.info(`[PAYSTACK-${requestId}] Signature verified ✓`);
    next();
  } catch (error) {
    logger.error(
      `[PAYSTACK-${requestId}] Signature verification error: ${error}`,
    );
    res.status(500).json({
      error: 'Internal Server Error',
      message: 'Signature verification failed',
      code: 'SIGNATURE_VERIFICATION_ERROR',
      requestId,
      timestamp: new Date().toISOString(),
    });
  }
};
