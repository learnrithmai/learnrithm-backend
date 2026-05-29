/**
 * RevenueCat Webhook Handler
 *
 * Handles all RevenueCat webhook events for subscription management.
 * Processes events like INITIAL_PURCHASE, RENEWAL, CANCELLATION, EXPIRATION, BILLING_ISSUE, etc.
 * Updates user subscription status in MongoDB based on RevenueCat events.
 */

import { Request, Response, NextFunction } from 'express';
import { Router } from 'express';
import prisma from '@/config/db/prisma';
import log from '@/utils/chalkLogger';
import { dispatchPurchaseEvent } from '@/services/adTracking';
import { sendAppsFlyerSubscription } from '@/services/adTracking/appsflyerService';

const router = Router();

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface RevenueCatWebhookBody {
  api_version: string;
  event: RevenueCatEvent;
}

interface RevenueCatEvent {
  type: string;
  app_user_id: string;
  original_app_user_id?: string;
  aliases?: string[];
  entitlement_ids: string[];
  product_id?: string;
  expiration_at_ms?: number;
  purchased_at_ms?: number;
  environment: string;
  cancel_reason?: string;
  expiration_reason?: string;
  // Additional fields that may be present
  [key: string]: any;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Extract price from product ID
 * This is a simple fallback - in production, fetch actual prices from your product catalog
 */
function extractPriceFromProductId(productId: string | undefined): number | undefined {
  if (!productId) return undefined;

  const productIdLower = productId.toLowerCase();

  // Simple pattern matching based on common naming conventions
  if (productIdLower.includes('weekly') || productIdLower.includes('week')) {
    return 4.99; // Example weekly price
  } else if (productIdLower.includes('monthly') || productIdLower.includes('month')) {
    return 9.99; // Example monthly price
  } else if (productIdLower.includes('annual') || productIdLower.includes('yearly') || productIdLower.includes('year')) {
    return 79.99; // Example annual price
  }

  // Default fallback
  return 9.99;
}

/**
 * Verify the request came from RevenueCat by checking the Authorization header.
 * In the RevenueCat dashboard, set an Authorization header value (a secret string).
 * Store that same string in REVENUECAT_WEBHOOK_AUTH_HEADER env var.
 */
function verifyRevenueCatWebhook(req: Request, res: Response, next: NextFunction) {
  const authHeader = req.headers['authorization'];
  const expectedSecret = process.env.REVENUECAT_WEBHOOK_AUTH_HEADER;

  if (!expectedSecret) {
    log.error('[RevenueCat Webhook] REVENUECAT_WEBHOOK_AUTH_HEADER env var is not set');
    return res.status(500).json({ error: 'Webhook secret not configured' });
  }

  if (!authHeader || authHeader !== expectedSecret) {
    log.warn('[RevenueCat Webhook] Unauthorized request — invalid auth header');
    return res.status(401).json({ error: 'Unauthorized' });
  }

  next();
}

/**
 * Core handler: updates User subscription state in the database
 * based on the RevenueCat event type.
 *
 * RevenueCat identifies users by app_user_id (which you set when calling
 * Purchases.logIn() or Purchases.configure() in the frontend).
 * This should match the user's ID in your own database.
 */
async function handleRevenueCatEvent(event: RevenueCatEvent): Promise<void> {
  const {
    type,
    app_user_id,
    original_app_user_id,
    aliases = [],
    entitlement_ids = [],
    product_id,
    expiration_at_ms,
    purchased_at_ms,
    environment,
    cancel_reason,
    expiration_reason,
  } = event;

  // Skip sandbox events in production to avoid polluting data.
  // Remove this check if you want to process sandbox events too.
  if (environment === 'SANDBOX' && process.env.NODE_ENV === 'production') {
    log.info(`[RevenueCat Webhook] Skipping SANDBOX event in production: ${type}`);
    return;
  }

  // Build list of all user IDs to search — RevenueCat may use aliases
  const candidateUserIds = [app_user_id, original_app_user_id, ...aliases].filter(Boolean);

  // Find the user in your DB. The app_user_id you pass to Purchases.logIn()
  // should be the user's DB id (or a stable identifier you can look up).
  // Adjust the where clause to match how you store this.
  let user = null;
  for (const candidateId of candidateUserIds) {
    user = await prisma.user.findFirst({
      where: {
        OR: [
          { id: candidateId as string },
          { revenuecatUserId: candidateId as string },
        ],
      },
    });
    if (user) break;
  }

  if (!user) {
    log.warn(`[RevenueCat Webhook] No user found for app_user_id: ${app_user_id}, aliases: ${aliases.join(', ')}`);
    // Still return success so RevenueCat doesn't keep retrying for unknown users
    return;
  }

  log.info(`[RevenueCat Webhook] Processing event: ${type} for user: ${user.id}`);

  const hasProEntitlement = entitlement_ids.includes('pro'); // ← Replace 'pro' with your actual entitlement identifier from RevenueCat dashboard

  switch (type) {
    case 'INITIAL_PURCHASE':
    case 'RENEWAL':
    case 'UNCANCELLATION':
    case 'SUBSCRIPTION_EXTENDED': {
      // Determine plan type from product_id
      // This helps unify RevenueCat with Polar/Paystack subscription handling
      let planType: string = 'charged_monthly'; // Default
      if (product_id) {
        const productId = product_id.toLowerCase();
        if (productId.includes('annual') || productId.includes('yearly') || productId.includes('year')) {
          planType = 'charged_yearly';
        } else if (productId.includes('weekly') || productId.includes('week')) {
          planType = 'charged_weekly';
        } else {
          planType = 'charged_monthly'; // Default to monthly
        }
      }

      // User has an active subscription — grant pro access
      await prisma.user.update({
        where: { id: user.id },
        data: {
          isPro: hasProEntitlement || entitlement_ids.length > 0,
          subscriptionStatus: 'active',
          subscriptionPlan: product_id || null,
          subscriptionExpiresAt: expiration_at_ms ? new Date(expiration_at_ms) : null,
          subscriptionPurchasedAt: purchased_at_ms ? new Date(purchased_at_ms) : null,
          revenuecatEntitlements: entitlement_ids,
          revenuecatUserId: app_user_id,
          // Also update plan field for unified subscription checking
          plan: planType as any,
        },
      });
      log.info(`[RevenueCat Webhook] ✅ Granted pro access to user: ${user.id} (Plan: ${planType})`);

      // Fire ad conversion tracking events (non-blocking)
      // Extract purchase amount from product_id or use default
      // In production, you should fetch the actual price from RevenueCat or your product catalog
      const purchaseAmount = extractPriceFromProductId(product_id) || 9.99; // Default fallback
      const orderId = `${type}_${app_user_id}_${Date.now()}`;

      // Dispatch to all ad platforms (Meta, TikTok, X)
      // This runs asynchronously and won't block the webhook response
      dispatchPurchaseEvent({
        userId: user.id,
        amount: purchaseAmount,
        currency: 'USD',
        orderId,
        productName: product_id || 'Pro Subscription',
        userEmail: user.email,
        userPhone: user.phoneNumber || undefined,
        // Note: IP and user agent not available in webhook context
        // These will be undefined, which is acceptable for CAPI
      }).catch(err => {
        // Log errors but don't fail the webhook
        log.error(`[RevenueCat Webhook] Ad tracking failed:`, err);
      });

      // Send AppsFlyer subscription event (server-to-server)
      // Determine if this is a trial, subscription, or renewal
      const isTrial = product_id?.toLowerCase().includes('trial');
      const isRenewal = type === 'RENEWAL';

      sendAppsFlyerSubscription({
        userId: user.id,
        amount: purchaseAmount,
        currency: 'USD',
        orderId,
        productName: product_id || 'Pro Subscription',
        userEmail: user.email,
        isTrial,
        isRenewal,
      }).catch(err => {
        // Log errors but don't fail the webhook
        log.error(`[RevenueCat Webhook] AppsFlyer tracking failed:`, err);
      });

      break;
    }

    case 'CANCELLATION': {
      // User cancelled — the subscription may still be active until expiration.
      // We mark them as cancelled but keep isPro = true until EXPIRATION fires.
      // cancel_reason: UNSUBSCRIBE | BILLING_ERROR | DEVELOPER_INITIATED | PRICE_INCREASE | CUSTOMER_SUPPORT | UNKNOWN
      const isRefund = cancel_reason === 'CUSTOMER_SUPPORT';
      await prisma.user.update({
        where: { id: user.id },
        data: {
          subscriptionStatus: isRefund ? 'refunded' : 'cancelled',
          // Only remove pro access immediately if it was a refund
          ...(isRefund ? {
            isPro: false,
            revenuecatEntitlements: [],
            plan: 'free' as any, // Revert to free plan
          } : {}),
        },
      });
      log.info(`[RevenueCat Webhook] ⚠️ Subscription cancelled (reason: ${cancel_reason}) for user: ${user.id}`);
      break;
    }

    case 'EXPIRATION': {
      // Subscription has fully expired — revoke pro access
      await prisma.user.update({
        where: { id: user.id },
        data: {
          isPro: false,
          subscriptionStatus: 'expired',
          revenuecatEntitlements: [],
          subscriptionExpiresAt: expiration_at_ms ? new Date(expiration_at_ms) : null,
          plan: 'free' as any, // Revert to free plan
        },
      });
      log.info(`[RevenueCat Webhook] ❌ Subscription expired for user: ${user.id}`);
      break;
    }

    case 'BILLING_ISSUE': {
      // Payment failed — do NOT revoke access yet (grace period may apply)
      // RevenueCat will send EXPIRATION when grace period ends
      await prisma.user.update({
        where: { id: user.id },
        data: {
          subscriptionStatus: 'billing_issue',
        },
      });
      log.info(`[RevenueCat Webhook] 💳 Billing issue for user: ${user.id}`);
      break;
    }

    case 'TRANSFER': {
      // Subscription transferred to another user ID — handle if you support account merging
      log.info(`[RevenueCat Webhook] 🔄 Transfer event received (no action taken)`);
      break;
    }

    case 'TEST': {
      log.info('[RevenueCat Webhook] ✅ Test event received successfully');
      break;
    }

    default: {
      log.info(`[RevenueCat Webhook] Unhandled event type: ${type}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Express handler (exported)
// ---------------------------------------------------------------------------

/**
 * POST /api/webhooks/revenuecat
 *
 * Main webhook endpoint for RevenueCat events.
 * Responds immediately with 200, then processes events asynchronously.
 */
router.post('/', verifyRevenueCatWebhook, async (req: Request, res: Response) => {
  // Respond with 200 immediately — RevenueCat expects a fast response.
  // Process the event asynchronously.
  res.status(200).json({ received: true });

  try {
    const { api_version, event } = req.body as RevenueCatWebhookBody;

    if (!event) {
      log.error('[RevenueCat Webhook] No event in request body');
      return;
    }

    log.info(`[RevenueCat Webhook] Received event: ${event.type}, API version: ${api_version}`);

    await handleRevenueCatEvent(event);
  } catch (error) {
    // Don't throw — the 200 was already sent. Log for monitoring.
    log.error('[RevenueCat Webhook] Error processing event:', error instanceof Error ? error.message : String(error));
  }
});

export default router;