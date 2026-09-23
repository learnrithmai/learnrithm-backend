/**
 * RevenueCat Webhook Handler
 *
 * Handles all RevenueCat webhook events for subscription management.
 * Processes events like INITIAL_PURCHASE, RENEWAL, CANCELLATION, EXPIRATION, BILLING_ISSUE, etc.
 * Updates user subscription status in MongoDB based on RevenueCat events.
 */

import { Request, Response, NextFunction } from 'express';
import { Router } from 'express';
import * as Sentry from '@sentry/node';
import prisma from '@/config/db/prisma';
import log from '@/utils/chalkLogger';
import { isValidObjectId } from '@/utils/userUtils';
import { dispatchPurchaseEvent, dispatchStartTrialEvent, dispatchAddToCartEvent } from '@/services/adTracking';
import { sendExpoNotificationToUsers } from '@/services/expoNotificationService';
import { sendAppsFlyerSubscription } from '@/services/adTracking/appsflyerService';
import { notifyTelegramPurchase } from '@/services/telegramPurchaseNotifier';
import {
  sendExpoProUpgradeNotification,
  sendExpoSubscriptionCancellationNotification,
  sendExpoSubscriptionExpirationNotification,
  sendExpoBillingIssueNotification
} from '@/services/expoNotificationService';
import { enqueueWebhookEvent, markWebhookEventProcessed } from '@/utils/webhookEvents';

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
  // Real price fields from RevenueCat
  price_in_purchased_currency?: number;
  currency?: string;
  transaction_id?: string;
  store?: string;
  // Additional fields that may be present
  [key: string]: any;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Track paywall events for conversion analytics
 * Helps optimize paywall design, messaging, and conversion funnel
 */
async function trackPaywallEvent(
  userId: string,
  eventType: 'impression' | 'closed' | 'payment_cancelled' | 'exit_offer_shown' | 'component_interaction',
  eventData: any = {}
): Promise<void> {
  try {
    // Store paywall event in database for analytics
    await prisma.paywallEvent.create({
      data: {
        userId: userId,
        eventType: eventType,
        eventData: eventData as any,
        timestamp: new Date(),
      } as any
    });

    // Update user's paywall interaction stats based on event type
    if (eventType === 'impression') {
      await prisma.user.update({
        where: { id: userId },
        data: {
          paywallImpressions: {
            increment: 1,
          },
          lastPaywallInteraction: new Date(),
          paywallConversionStage: 'awareness',
        },
      });
    } else if (eventType === 'closed') {
      await prisma.user.update({
        where: { id: userId },
        data: {
          paywallDismissCount: {
            increment: 1,
          },
          lastPaywallClosedAt: new Date(),
          lastPaywallInteraction: new Date(),
          paywallConversionStage: 'consideration',
        },
      });
    } else {
      await prisma.user.update({
        where: { id: userId },
        data: {
          lastPaywallInteraction: new Date(),
          paywallConversionStage: 'interest',
        },
      });
    }

    log.info(`[Paywall Analytics] Tracked ${eventType} for user: ${userId}`);
  } catch (error) {
    log.error(`[Paywall Analytics] Failed to track event:`, error);
  }
}

/**
 * Send paywall recovery notifications based on event type
 * Uses Gen Z messaging and creates urgency for conversions
 */
async function sendPaywallRecoveryNotification(
  userId: string,
  recoveryType: 'closed' | 'payment_cancelled'
): Promise<void> {
  try {
    let title = '';
    let message = '';

    if (recoveryType === 'closed') {
      // High-urgency win-back messages for closed paywalls
      const recoveryMessages = [
        {
          title: 'Wait! Don\'t miss 50% OFF! 💰',
          message: 'Come back in the next 10 minutes for HALF PRICE! Limited time offer! 🔥'
        },
        {
          title: '50% OFF expiring! ⏰',
          message: 'Your exclusive discount is waiting! 50% OFF if you upgrade now! Don\'t miss out! 🎯'
        },
        {
          title: 'We made you an offer! 💫',
          message: '50% OFF Pro access for the next 10 minutes only! Come claim it! 🚀'
        }
      ];

      const randomMessage = recoveryMessages[Math.floor(Math.random() * recoveryMessages.length)];
      title = randomMessage.title;
      message = randomMessage.message;
    } else {
      // Trust-building messages for payment cancellation
      const trustMessages = [
        {
          title: 'Payment concerns? We got you! 🔒',
          message: 'Secure payment, cancel anytime. 50% OFF if you try now! Risk-free! 💳'
        },
        {
          title: 'Trust us! 50% OFF inside! 🛡️',
          message: 'Secure payment + satisfaction guarantee. 50% OFF if you upgrade now! 🔥'
        },
        {
          title: 'No worries! 50% OFF Pro access! 💪',
          message: 'Secure payment, cancel anytime. Half price if you upgrade now! Trust us! 🎯'
        }
      ];

      const randomMessage = trustMessages[Math.floor(Math.random() * trustMessages.length)];
      title = randomMessage.title;
      message = randomMessage.message;
    }

    // Send recovery notification
    await sendExpoNotificationToUsers(
      [userId],
      title,
      message,
      {
        type: 'paywall_recovery',
        recovery_type: recoveryType,
        discount_percent: 50,
        urgency_minutes: 10
      }
    );

    log.info(`[Paywall Recovery] Sent ${recoveryType} recovery notification to user: ${userId}`);
  } catch (error) {
    log.error(`[Paywall Recovery] Failed to send notification:`, error);
  }
}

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
    entitlement_ids: rawEntitlementIds = [],
    product_id,
    expiration_at_ms,
    purchased_at_ms,
    environment,
    cancel_reason,
    expiration_reason,
    // Store country (ISO-2) when the receipt provides it — used for founder alerts.
    country_code,
    // "trial" while the current period is a trial (incl. at cancellation time).
    period_type,
  } = event as any;

  // RevenueCat sends `entitlement_ids: null` (not undefined) for some events
  // (e.g. INITIAL_PURCHASE). Destructure defaults only cover undefined, so a null
  // value would crash the `.includes()`/`.length` calls below. Normalize to [].
  const entitlement_ids: string[] = Array.isArray(rawEntitlementIds)
    ? rawEntitlementIds
    : [];

  // Skip sandbox events in production to avoid polluting data.
  // Remove this check if you want to process sandbox events too.
  if (environment === 'SANDBOX' && process.env.NODE_ENV === 'production') {
    log.info(`[RevenueCat Webhook] Skipping SANDBOX event in production: ${type}`);
    return;
  }

  // ADDITIONAL LOGGING: Always log environment for debugging
  log.info(`[RevenueCat Webhook] Processing ${environment} event: ${type}`);

  // Build list of all user IDs to search — RevenueCat may use aliases
  const candidateUserIds = [app_user_id, original_app_user_id, ...aliases].filter(Boolean);

  // Find the user in your DB. The app_user_id you pass to Purchases.logIn()
  // should be the user's DB id (or a stable identifier you can look up).
  // Adjust the where clause to match how you store this.
  let user = null;
  for (const candidateId of candidateUserIds) {
    // Build query conditions dynamically
    // Only query the 'id' field (ObjectId) if candidateId is a valid ObjectId format
    // Always query 'revenuecatUserId' (string field) since it accepts any format including RevenueCat anonymous IDs
    const orConditions: any[] = [
      { revenuecatUserId: candidateId as string },
    ];

    // Only add ObjectId condition if the candidateId matches MongoDB ObjectId format (24 hex chars)
    if (candidateId && isValidObjectId(candidateId)) {
      orConditions.push({ id: candidateId as string });
    }

    user = await prisma.user.findFirst({
      where: {
        OR: orConditions,
      },
    });
    if (user) break;
  }

  if (!user) {
    log.warn(`[RevenueCat Webhook] No user found for app_user_id: ${app_user_id}, aliases: ${aliases.join(', ')}`);
    log.warn(`[RevenueCat Webhook] Candidate IDs searched: ${JSON.stringify(candidateUserIds)}`);
    log.warn(`[RevenueCat Webhook] Event details: type=${type}, entitlement_ids=${JSON.stringify(entitlement_ids)}`);
    // Still return success so RevenueCat doesn't keep retrying for unknown users
    return;
  }

  log.info(`[RevenueCat Webhook] Processing event: ${type} for user: ${user.id}`);

  const hasProEntitlement = entitlement_ids.includes('pro'); // ← Replace 'pro' with your actual entitlement identifier from RevenueCat dashboard

  switch (type) {
    case 'INITIAL_PURCHASE':
    case 'TRIAL_CONVERSION': // paid conversion after trial → fires CompletePayment
    case 'RENEWAL':
    case 'UNCANCELLATION':
    case 'SUBSCRIPTION_EXTENDED':
    case 'NON_RENEWING_PURCHASE': {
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

      // User has an active subscription — grant pro access.
      // NOTE: RevenueCat commonly sends `entitlement_ids: null` / `[]` on
      // INITIAL_PURCHASE (the entitlement is not yet granted at event time —
      // confirmed by RC docs/community). The previous guard
      // `hasProEntitlement || entitlement_ids.length > 0` therefore evaluated
      // to false and explicitly wrote isPro=false on a real purchase, leaving
      // new subscribers stuck on FREE. These event types only fire for
      // authenticated, successful purchases, and Pro is the only paid tier, so
      // we grant isPro=true unconditionally here. EXPIRATION and refund
      // CANCELLATION below correctly revoke access.
      await prisma.user.update({
        where: { id: user.id },
        data: {
          isPro: true,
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
      log.info(`[RevenueCat Webhook] ✅ Granted pro access to user: ${user.id} (Plan: ${planType}, Event: ${type})`);

      // 🎉 Send the Pro-upgrade celebration via the single canonical Expo path.
      // (Previously this dual-sent through OneSignal AND Expo, so users with both
      // channels registered got TWO notifications for one upgrade. OneSignal is
      // being retired — the router + engine are Expo-only now.)
      sendExpoProUpgradeNotification(user.id).catch(err => {
        log.error(`[RevenueCat Webhook] Expo notification failed:`, err);
      });

      // Fire ad conversion tracking events (non-blocking)
      // Use real price from RevenueCat webhook if available, otherwise fallback to product ID estimation
      const purchaseAmount = (event as any).price_in_purchased_currency || extractPriceFromProductId(product_id) || 9.99;
      const currency = (event as any).currency || 'USD';
      const transactionId = (event as any).transaction_id;
      const orderId = transactionId || `${type}_${app_user_id}_${Date.now()}`;

      const isTrial = product_id?.toLowerCase().includes('trial');
      const isRenewal = type === 'RENEWAL';

      // Trial-vs-purchase logic for ad platforms:
      // a trial INITIAL_PURCHASE reports price 0 — sending CompletePayment would
      // log a $0 conversion AND double-fire the purchase intent. Send StartTrial
      // (TikTok-only) instead; CompletePayment fires for paid/converting events.
      const isTrialStart = type === 'INITIAL_PURCHASE' && isTrial && !isRenewal;

      if (isTrialStart) {
        dispatchStartTrialEvent({
          userId: user.id,
          amount: purchaseAmount,
          currency: currency,
          orderId,
          userEmail: user.email,
        }).catch(err => {
          log.error(`[RevenueCat Webhook] StartTrial tracking failed:`, err);
        });
      } else {
        // Dispatch to all ad platforms (Meta, TikTok, X)
        // This runs asynchronously and won't block the webhook response
        dispatchPurchaseEvent({
          userId: user.id,
          amount: purchaseAmount,
          currency: currency,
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
      }

      // Send AppsFlyer subscription event (server-to-server)
      // Determine if this is a trial, subscription, or renewal
      sendAppsFlyerSubscription({
        userId: user.id,
        amount: purchaseAmount,
        currency: currency,
        orderId,
        productName: product_id || 'Pro Subscription',
        userEmail: user.email,
        isTrial,
        isRenewal,
      }).catch(err => {
        // Log errors but don't fail the webhook
        log.error(`[RevenueCat Webhook] AppsFlyer tracking failed:`, err);
      });

      // Non-blocking founder Telegram alert for this money event
      notifyTelegramPurchase({
        eventType: isTrialStart ? 'trial_start'
          : type === 'TRIAL_CONVERSION' ? 'trial_conversion'
          : type === 'RENEWAL' ? 'renewal'
          : type === 'UNCANCELLATION' ? 'uncancellation'
          : 'purchase',
        platform: 'RevenueCat',
        user: { id: user.id, name: user.name, email: user.email, country: user.country },
        amount: purchaseAmount,
        currency: currency,
        product: product_id || 'Pro Subscription',
        planType,
        countryCode: country_code ?? null,
      }).catch(() => {});

      break;
    }

    case 'CANCELLATION': {
      // User cancelled — the subscription may still be active until expiration.
      // We mark them as cancelled but keep isPro = true until EXPIRATION fires.
      // cancel_reason: UNSUBSCRIBE | BILLING_ERROR | DEVELOPER_INITIATED | PRICE_INCREASE | CUSTOMER_SUPPORT | UNKNOWN
      const isRefund = cancel_reason === 'CUSTOMER_SUPPORT';

      // Get current expiration date before updating
      const currentUser = await prisma.user.findUnique({
        where: { id: user.id },
        select: { subscriptionExpiresAt: true }
      });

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

      // Non-blocking founder Telegram alert
      const cancelledDuringTrial =
        period_type === 'trial' || Boolean(product_id && product_id.toLowerCase().includes('trial'));
      notifyTelegramPurchase({
        eventType: isRefund ? 'refund' : cancelledDuringTrial ? 'trial_cancellation' : 'cancellation',
        platform: 'RevenueCat',
        user: { id: user.id, name: user.name, email: user.email, country: user.country },
        reason: cancel_reason || 'UNKNOWN',
        product: product_id,
        countryCode: country_code ?? null,
      }).catch(() => {});

      // Send cancellation notification (non-blocking)
      if (!isRefund) {
        sendExpoSubscriptionCancellationNotification(user.id, currentUser?.subscriptionExpiresAt || undefined).catch(err => {
          log.error(`[RevenueCat Webhook] Cancellation notification failed:`, err);
        });
      }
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

      // Non-blocking founder Telegram alert
      notifyTelegramPurchase({
        eventType: 'expiration',
        platform: 'RevenueCat',
        user: { id: user.id, name: user.name, email: user.email, country: user.country },
      }).catch(() => {});

      // Send expiration notification to encourage renewal (non-blocking)
      sendExpoSubscriptionExpirationNotification(user.id).catch(err => {
        log.error(`[RevenueCat Webhook] Expiration notification failed:`, err);
      });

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

      // Non-blocking founder Telegram alert
      notifyTelegramPurchase({
        eventType: 'billing_issue',
        platform: 'RevenueCat',
        user: { id: user.id, name: user.name, email: user.email, country: user.country },
      }).catch(() => {});

      // Send billing issue notification to prompt payment update (non-blocking)
      sendExpoBillingIssueNotification(user.id).catch(err => {
        log.error(`[RevenueCat Webhook] Billing issue notification failed:`, err);
      });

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

    // Paywall conversion events
    case 'PAYWALL_IMPRESSION': {
      log.info(`[RevenueCat Webhook] 🎪 Paywall shown to user: ${user.id}`);
      // Track paywall impression for analytics
      await trackPaywallEvent(user.id, 'impression', {
        product_id: product_id,
        entitlement_ids: entitlement_ids
      });
      // TikTok AddToCart — paywall impression as purchase-intent signal.
      // 24h per-user guard inside the dispatcher; value from product context.
      // IP intentionally omitted: webhook origin is RevenueCat, not the user.
      dispatchAddToCartEvent({
        userId: user.id,
        userEmail: user.email,
        ...(product_id ? { value: extractPriceFromProductId(product_id), currency: 'USD', productId: product_id } : {}),
      }).catch(err => {
        log.error('[RevenueCat Webhook] AddToCart tracking failed:', err);
      });
      break;
    }

    case 'PAYWALL_CLOSE': {
      log.warn(`[RevenueCat Webhook] 🚨 Paywall closed by user: ${user.id} - LOST CONVERSION OPPORTUNITY`);
      // Trigger immediate win-back campaign
      await trackPaywallEvent(user.id, 'closed', {
        product_id: product_id,
        entitlement_ids: entitlement_ids
      });
      // Send conversion recovery notification (50% discount)
      await sendPaywallRecoveryNotification(user.id, 'closed').catch(err => {
        log.error('[RevenueCat Webhook] Paywall recovery notification failed:', err);
      });
      break;
    }

    case 'PAYWALL_CANCEL': {
      log.warn(`[RevenueCat Webhook] 💳 Payment confirmation dismissed by user: ${user.id} - PAYMENT HESITATION`);
      // Trigger trust-building campaign
      await trackPaywallEvent(user.id, 'payment_cancelled', {
        product_id: product_id,
        entitlement_ids: entitlement_ids
      });
      // Send trust signals and social proof
      await sendPaywallRecoveryNotification(user.id, 'payment_cancelled').catch(err => {
        log.error('[RevenueCat Webhook] Payment cancel recovery notification failed:', err);
      });
      break;
    }

    case 'PAYWALL_EXIT_OFFER': {
      log.info(`[RevenueCat Webhook] 🎯 Exit offer shown to user: ${user.id} - LAST CHANCE MOMENT`);
      // Track exit offer effectiveness
      await trackPaywallEvent(user.id, 'exit_offer_shown', {
        product_id: product_id,
        entitlement_ids: entitlement_ids
      });
      break;
    }

    case 'PAYWALL_COMPONENT_INTERACTED': {
      log.info(`[RevenueCat Webhook] 🔥 Paywall component interaction by user: ${user.id}`);
      // Track specific component interactions for optimization
      await trackPaywallEvent(user.id, 'component_interaction', {
        product_id: product_id,
        entitlement_ids: entitlement_ids,
        interaction_type: event.interaction_type as string || 'unknown',
        component_id: event.component_id as string || 'unknown'
      });
      break;
    }

    default: {
      log.warn(`[RevenueCat Webhook] Unhandled event type: ${type} for user: ${user.id}`);
      log.warn(`[RevenueCat Webhook] Event details - entitlement_ids: ${JSON.stringify(entitlement_ids)}, product_id: ${product_id}`);
      // Check if this might be a manual entitlement grant
      if (entitlement_ids.includes('pro')) {
        log.warn(`[RevenueCat Webhook] User has pro entitlement but event type ${type} is not handled!`);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Express handler (exported)
// ---------------------------------------------------------------------------

/**
 * Build a deterministic event id for a RevenueCat event.
 * RC does not send a top-level id, so we compose one from the stable identifying
 * fields. Retries carry the SAME payload, so they produce the SAME id → the
 * WebhookEvent unique constraint makes retries idempotent.
 */
function buildRevenueCatEventId(event: RevenueCatEvent): string {
  const tx = event.transaction_id || 'notx';
  const ts = event.purchased_at_ms || event.expiration_at_ms || 0;
  const appUserId = event.app_user_id || event.original_app_user_id || 'anon';
  return `rc_${event.type}_${appUserId}_${tx}_${ts}`;
}

/**
 * POST /api/webhooks/revenuecat
 *
 * Main webhook endpoint for RevenueCat events.
 *
 * B-4 (durable): the event is enqueued to `WebhookEvent` BEFORE we respond, so a
 * crash after the 200 cannot lose a conversion. The 200 is returned only once the
 * event is safely persisted. Processing then runs to completion and records the
 * outcome; failures are captured to Sentry instead of being silently dropped.
 */
router.post('/', verifyRevenueCatWebhook as any, async (req: Request, res: Response) => {
  const { api_version, event } = req.body as RevenueCatWebhookBody;

  if (!event) {
    log.error('[RevenueCat Webhook] No event in request body');
    res.status(400).json({ error: 'No event in request body' });
    return;
  }

  // Deterministic id → idempotent across RC retries.
  const eventId = buildRevenueCatEventId(event);

  // 1. Enqueue BEFORE responding. If this fails, return 500 so RevenueCat retries.
  let alreadyProcessed = false;
  try {
    const enqueued = await enqueueWebhookEvent(eventId, `revenuecat:${event.type}`, req.body);
    alreadyProcessed = enqueued.alreadyProcessed;
  } catch (err) {
    log.error(
      '[RevenueCat Webhook] Failed to enqueue event — returning 500 so RC retries:',
      err instanceof Error ? err.message : String(err),
    );
    Sentry.captureException(err, {
      tags: { source: 'revenuecat-webhook', stage: 'enqueue' },
      extra: { eventId, eventType: event.type },
    });
    res.status(500).json({ error: 'Failed to enqueue event' });
    return;
  }

  // 2. Respond 200 now that the event is durably stored. RC expects a fast reply.
  res.status(200).json({ received: true, eventId, deduplicated: alreadyProcessed });

  // 3. If this exact event was already fully processed, do not re-run side effects.
  if (alreadyProcessed) {
    log.info(`[RevenueCat Webhook] Event ${eventId} already processed — skipping`);
    return;
  }

  log.info(`[RevenueCat Webhook] Received event: ${event.type}, API version: ${api_version}`);
  log.info(`[RevenueCat Webhook] Event payload - app_user_id: ${event.app_user_id}, entitlement_ids: ${JSON.stringify(event.entitlement_ids)}, product_id: ${event.product_id}`);

  // 4. Process asynchronously (the 200 is already sent) and record the outcome.
  try {
    await handleRevenueCatEvent(event);
    await markWebhookEventProcessed(eventId, true);
    log.info(`[RevenueCat Webhook] Event ${eventId} processed successfully`);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    log.error('[RevenueCat Webhook] Error processing event:', msg);
    await markWebhookEventProcessed(eventId, false, msg);
    // Surface the failure instead of silently dropping it.
    Sentry.captureException(error, {
      tags: { source: 'revenuecat-webhook', stage: 'process' },
      extra: { eventId, eventType: event.type, appUserId: event.app_user_id },
    });
  }
});

export default router;