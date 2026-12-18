/**
 * RevenueCat Webhook Handler
 *
 * Handles all RevenueCat webhook events for subscription management.
 * Processes events like INITIAL_PURCHASE, RENEWAL, CANCELLATION, EXPIRATION, BILLING_ISSUE, etc.
 * Updates user subscription status in MongoDB based on RevenueCat events.
 */

import { Request, Response, NextFunction } from 'express';
import { holdsActiveXpProPass } from '@/utils/paymentUtils';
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
import {
  buildRevenueCatInvoice,
  buildRevenueCatEventId,
  decideRevenueCatAdTracking,
  estimatePriceFromProductId,
  mapRevenueCatBillingReason,
  resolveRevenueCatPlanType,
  type RevenueCatProductMeta,
} from '@/utils/webhookInvoiceUtils';
import { grantCredits, hasLedgerEntry, clawbackCredits } from '@/services/avatar/creditService';
import { sendPlanStartedEmail } from '@/services/email/planStartedEmail';

const router = Router();

// ---------------------------------------------------------------------------
// Authoritative product → duration cache (plan detection fix)
// ---------------------------------------------------------------------------
//
// Live store ids ("000003", "africa", "learnrithmai_.:learnrithm2026", …)
// carry NO period keywords, so the old product-name heuristic mis-filed real
// weekly/yearly products as charged_monthly (live: a P1W product stored
// charged_monthly). The RevenueCat v2 products API is authoritative — every
// product exposes `store_identifier` + `subscription.duration` in ISO-8601
// ('P1W' | 'P1M' | 'P1Y'). We fetch lazily and cache for 1h; any failure
// degrades to the legacy name heuristic and NEVER throws into the webhook.

const REVENUECAT_PRODUCTS_TTL_MS = 60 * 60 * 1000;

let revenueCatProductCache: Map<string, RevenueCatProductMeta> | null = null;
let revenueCatProductCacheAt = 0;
let revenueCatProductCacheInFlight: Promise<Map<string, RevenueCatProductMeta>> | null = null;

/** Product catalog keyed by store_identifier (= webhook `product_id`). */
async function getRevenueCatProductDurations(): Promise<Map<string, RevenueCatProductMeta>> {
  if (revenueCatProductCache && Date.now() - revenueCatProductCacheAt < REVENUECAT_PRODUCTS_TTL_MS) {
    return revenueCatProductCache;
  }
  if (revenueCatProductCacheInFlight) return revenueCatProductCacheInFlight;

  revenueCatProductCacheInFlight = (async () => {
    const entries = new Map<string, RevenueCatProductMeta>();
    try {
      const projectId = process.env.REVENUECAT_PROJECT_ID;
      const secretKey = process.env.REVENUECAT_V2_SECRET_KEY;
      if (!projectId || !secretKey) {
        throw new Error('REVENUECAT_PROJECT_ID / REVENUECAT_V2_SECRET_KEY not set');
      }

      let cursor: string | undefined;
      do {
        const url = new URL(
          `https://api.revenuecat.com/v2/projects/${encodeURIComponent(projectId)}/products`,
        );
        url.searchParams.set('limit', '100');
        if (cursor) url.searchParams.set('starting_after', cursor);
        const resp = await fetch(url, {
          headers: { Authorization: `Bearer ${secretKey}` },
        });
        if (!resp.ok) throw new Error(`products API responded ${resp.status}`);
        const body: any = await resp.json();
        for (const item of body?.items ?? []) {
          if (typeof item?.store_identifier !== 'string' || !item.store_identifier) continue;
          entries.set(item.store_identifier, {
            duration: item.subscription?.duration ?? null,
            displayName: typeof item.display_name === 'string' ? item.display_name : null,
          });
        }
        cursor = typeof body?.next_cursor === 'string' ? body.next_cursor : undefined;
      } while (cursor);

      log.info(
        `[RevenueCat Webhook] Loaded ${entries.size} product durations from the RC products API`,
      );
    } catch (err) {
      // Degrade, never throw: webhook processing falls back to the legacy
      // product-name heuristic until the TTL expires and we retry.
      log.warn(
        `[RevenueCat Webhook] Product duration fetch failed — falling back to name heuristic:`,
        err instanceof Error ? err.message : String(err),
      );
    }
    revenueCatProductCache = entries;
    revenueCatProductCacheAt = Date.now();
    return entries;
  })();

  try {
    return await revenueCatProductCacheInFlight;
  } finally {
    revenueCatProductCacheInFlight = null;
  }
}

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
  // PRODUCT_CHANGE carries the post-change product in new_product_id
  new_product_id?: string;
  // TRANSFER events carry the source/target app_user_id arrays
  transferred_from?: string[] | null;
  transferred_to?: string[] | null;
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

/** Coerce an RC id array field (`transferred_from`/`transferred_to`) — RC may
 *  also send null instead of an array, which would crash `.filter`/spread. */
function normalizeIdArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === 'string' && v.trim() !== '')
    : [];
}

// ---------------------------------------------------------------------------
// Avatar-tutor credit policy (Unit E) — pure decisions, no side effects
// ---------------------------------------------------------------------------
//
// Kept beside the route (and exported) for the same reason the plan/trial
// branching lives in webhookInvoiceUtils: the decision is unit-testable in
// isolation while handleRevenueCatEvent owns the ledger side effects.
//
// Store product ids for avatar credit consumables follow `credits_<n>` (e.g.
// credits_10 = a 10-credit pack). Subscription products (monthlyafrica, 00002,
// …) never match, so they keep flowing through the subscription logic below.

/** Grant decision for the avatar credit ledger. */
export type AvatarCreditGrant =
  | { kind: 'pack'; amount: number }
  | { kind: 'welcome'; amount: 10 };

/** Pure decision: does this RC event grant avatar credits?
 *  Product ids are matched case-insensitively: the App Store product
 *  `Credits_10` (capital C, immutable ASC id) must grant the same as
 *  `credits_10` — any credits-prefixed id is ours by construction. */
export function decideAvatarCreditGrant(
  type: string,
  productId: string | null | undefined,
  isTrialStart: boolean,
): AvatarCreditGrant | null {
  const m = /^credits_(\d+)$/.exec(String(productId ?? '').toLowerCase());
  if (type === 'NON_RENEWING_PURCHASE' && m) return { kind: 'pack', amount: parseInt(m[1]!, 10) };
  if (type === 'INITIAL_PURCHASE' && !isTrialStart) return { kind: 'welcome', amount: 10 };
  return null;
}

/** Pure decision: does this RC event claw back credit-pack credits (store refund)? */
export function decideAvatarCreditClawback(
  type: string,
  productId: string | null | undefined,
): number | null {
  const m = /^credits_(\d+)$/.exec(String(productId ?? '').toLowerCase());
  if (type === 'REFUND' && m) return parseInt(m[1]!, 10);
  return null;
}

/** Find DB users matching any of the given RC ids (revenuecatUserId OR ObjectId
 *  id). Returns deduplicated rows — used by the TRANSFER linking logic. */
async function findUsersByRevenueCatIds(
  ids: string[],
): Promise<{ id: string; revenuecatUserId: string | null }[]> {
  const users: { id: string; revenuecatUserId: string | null }[] = [];
  const seen = new Set<string>();
  for (const rcId of ids) {
    // Always query 'revenuecatUserId' (string field, accepts any format
    // including $RCAnonymousID:…); only query 'id' for valid ObjectIds.
    const orConditions: any[] = [{ revenuecatUserId: rcId }];
    if (isValidObjectId(rcId)) {
      orConditions.push({ id: rcId });
    }
    const matches = await prisma.user.findMany({
      where: { OR: orConditions },
      select: { id: true, revenuecatUserId: true },
    });
    for (const u of matches) {
      if (!seen.has(u.id)) {
        seen.add(u.id);
        users.push(u);
      }
    }
  }
  return users;
}

/**
 * TRANSFER linking (conservative). RC TRANSFER events carry
 * `transferred_from[]` / `transferred_to[]` app_user_id arrays — typically an
 * anonymous id merging into a logged-in id. Future events arrive under the
 * transferred_to id, so we make exactly that id resolvable:
 *   - a user row already matching a transferred_to id → nothing to do (future
 *     events already resolve); log only.
 *   - exactly ONE user row matches a transferred_from id, NO row matches a
 *     transferred_to id, and there is a single unambiguous to-id → repoint
 *     that row's revenuecatUserId at the transferred_to id.
 * Anything ambiguous (0 or 2+ candidates, multiple to-ids) is logged and left
 * alone — we never guess which account owns the subscription. Never throws.
 */
async function handleRevenueCatTransfer(event: RevenueCatEvent): Promise<void> {
  try {
    const transferredFrom = normalizeIdArray(event.transferred_from);
    const transferredTo = normalizeIdArray(event.transferred_to);

    if (transferredFrom.length === 0 || transferredTo.length === 0) {
      log.info(
        '[RevenueCat Webhook] TRANSFER without transferred_from/transferred_to arrays — nothing to link',
      );
      return;
    }

    const [fromUsers, toUsers] = await Promise.all([
      findUsersByRevenueCatIds(transferredFrom),
      findUsersByRevenueCatIds(transferredTo),
    ]);

    if (toUsers.length > 1) {
      log.warn(
        `[RevenueCat Webhook] TRANSFER ambiguous — ${toUsers.length} users match transferred_to ${JSON.stringify(transferredTo)}; skipping link`,
      );
      return;
    }
    if (toUsers.length === 1) {
      log.info(
        `[RevenueCat Webhook] TRANSFER: transferred_to already resolves to user ${toUsers[0].id} — no link needed`,
      );
      return;
    }

    if (transferredTo.length > 1) {
      log.warn(
        `[RevenueCat Webhook] TRANSFER ambiguous — multiple transferred_to ids ${JSON.stringify(transferredTo)}; skipping link`,
      );
      return;
    }
    if (fromUsers.length !== 1) {
      log.warn(
        `[RevenueCat Webhook] TRANSFER — ${fromUsers.length} users match transferred_from ${JSON.stringify(transferredFrom)} (need exactly 1); skipping link`,
      );
      return;
    }

    await prisma.user.update({
      where: { id: fromUsers[0].id },
      data: { revenuecatUserId: transferredTo[0] },
    });
    log.info(
      `[RevenueCat Webhook] 🔗 TRANSFER linked user ${fromUsers[0].id}: revenuecatUserId ${fromUsers[0].revenuecatUserId} → ${transferredTo[0]}`,
    );
  } catch (err) {
    log.error('[RevenueCat Webhook] TRANSFER linking failed:', err);
  }
}

/**
 * Core handler: updates User subscription state in the database
 * based on the RevenueCat event type.
 *
 * RevenueCat identifies users by app_user_id (which you set when calling
 * Purchases.logIn() or Purchases.configure() in the frontend).
 * This should match the user's ID in your own database.
 *
 * Returns:
 *   - 'processed'       → side effects ran, mark the WebhookEvent processed.
 *   - 'skipped'         → intentionally ignored (sandbox-in-prod), mark processed.
 *   - 'retryable'       → a side effect failed mid-flight (e.g. avatar credit
 *                         grant); lastError is already recorded — do NOT mark
 *                         processed so a replay can complete it.
 *   - 'user_unresolved' → app_user_id matches no DB user; do NOT mark
 *                         processed so a future replay (TRANSFER link, user
 *                         linking their RC id) can pick the event up.
 */
async function handleRevenueCatEvent(
  event: RevenueCatEvent,
): Promise<'processed' | 'skipped' | 'retryable' | 'user_unresolved'> {
  const {
    type,
    app_user_id,
    original_app_user_id,
    aliases: rawAliases = [],
    entitlement_ids: rawEntitlementIds = [],
    product_id,
    new_product_id,
    expiration_at_ms,
    purchased_at_ms,
    environment,
    cancel_reason,
    expiration_reason,
    // Store country (ISO-2) when the receipt provides it — used for founder alerts.
    country_code,
    // "trial" while the current period is a trial (incl. at cancellation time).
    period_type,
    // Email the app set as an RC subscriber attribute — the last-resort match
    // key when the purchaser was never identified via Purchases.logIn().
    subscriber_attributes: rawSubscriberAttributes,
  } = event as any;

  // RevenueCat sends `entitlement_ids: null` (not undefined) for some events
  // (e.g. INITIAL_PURCHASE). Destructure defaults only cover undefined, so a null
  // value would crash the `.includes()`/`.length` calls below. Normalize to [].
  const entitlement_ids: string[] = Array.isArray(rawEntitlementIds)
    ? rawEntitlementIds
    : [];
  // Same for `aliases: null` (destructuring defaults don't cover null — the
  // spread below would throw).
  const aliases: string[] = Array.isArray(rawAliases) ? rawAliases : [];

  // Skip sandbox events in production to avoid polluting data.
  // Remove this check if you want to process sandbox events too.
  if (environment === 'SANDBOX' && process.env.NODE_ENV === 'production') {
    log.info(`[RevenueCat Webhook] Skipping SANDBOX event in production: ${type}`);
    return 'skipped';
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
    // TRANSFER is the one event type that can CREATE user linkage — run its
    // conservative linking before bailing (the "anonymous purchaser logs in
    // later" flow). It is also safe/no-op when it cannot link exactly one row.
    if (type === 'TRANSFER') {
      await handleRevenueCatTransfer(event);
    }

    // Last-resort attribution: an anonymous purchaser whose app never ran
    // Purchases.logIn() (OAuth sign-in gap) still usually carries the $email
    // subscriber attribute the app sets — match THAT so the purchase lands on
    // the account the human thinks they paid on. Without this, money events
    // from anonymous buyers are invisible to their account forever.
    const subscriberAttributes = (rawSubscriberAttributes ?? {}) as Record<string, { value?: string } | undefined>;
    const purchaserEmail = subscriberAttributes.$email?.value;
    if (purchaserEmail) {
      user = await prisma.user.findFirst({
        where: { email: { equals: purchaserEmail, mode: 'insensitive' } },
      });
      if (user) {
        log.warn(`[RevenueCat Webhook] Anonymous app_user_id ${app_user_id} matched user ${user.id} via $email subscriber attribute`);
      }
    }

    if (!user) {
      log.warn(`[RevenueCat Webhook] No user found for app_user_id: ${app_user_id}, aliases: ${aliases.join(', ')}`);
      log.warn(`[RevenueCat Webhook] Candidate IDs searched: ${JSON.stringify(candidateUserIds)}`);
      log.warn(`[RevenueCat Webhook] Event details: type=${type}, entitlement_ids=${JSON.stringify(entitlement_ids)}`);
      // Still return success so RevenueCat doesn't keep retrying for unknown users,
      // but signal 'user_unresolved' so the caller leaves the WebhookEvent row
      // processed=false — a future replay (after TRANSFER linking or the user
      // logging in and matching) can then pick this money event up instead of it
      // being marked processed forever.
      return 'user_unresolved';
    }
  }

  log.info(`[RevenueCat Webhook] Processing event: ${type} for user: ${user.id}`);

  const hasProEntitlement = entitlement_ids.includes('pro'); // ← Replace 'pro' with your actual entitlement identifier from RevenueCat dashboard

  switch (type) {
    case 'INITIAL_PURCHASE':
    case 'TRIAL_CONVERSION': // paid conversion after trial → fires CompletePayment
    case 'NON_TRIAL_CONVERSION': // direct paid conversion (no trial) — previously unhandled
    case 'PRODUCT_CHANGE': // upgrade/downgrade mid-cycle — previously unhandled
    case 'RENEWAL':
    case 'UNCANCELLATION':
    case 'SUBSCRIPTION_EXTENDED':
    case 'NON_RENEWING_PURCHASE': {
      // ── AVATAR CREDITS (Unit E) ───────────────────────────────────────────
      // Credit packs (`credits_<n>` consumables) and first-time subscribers
      // earn avatar-tutor credits. Runs BEFORE the subscription logic:
      //   - pack: grant + early-return — a consumable is NOT a subscription,
      //     so the isPro/subscriptionStatus writes below must not apply.
      //   - welcome: grant once (ledger-guarded), then FALL THROUGH so the
      //     existing INITIAL_PURCHASE handling (isPro, invoice, tracking)
      //     still runs.
      // `isTrialStart` below mirrors decideRevenueCatAdTracking's computation
      // (the util's own `isTrialStart` is only derived further down, after the
      // plan-type resolution): trial starts earn no welcome credits.
      {
        const avatarTrialStart =
          type === 'INITIAL_PURCHASE' &&
          String(period_type ?? '').trim().toLowerCase() === 'trial';
        const grant = decideAvatarCreditGrant(type, product_id, avatarTrialStart);
        if (grant) {
          try {
            if (grant.kind === 'pack') {
              await grantCredits({
                userId: user.id,
                amount: grant.amount,
                type: 'PURCHASE',
                reason: `rc:${product_id}`,
              });
              log.info(`[RC Webhook] Granted ${grant.amount} avatar credits to user ${user.id} (${product_id})`);
              return 'processed';
            }
            if (grant.kind === 'welcome') {
              // One-time only — RC retries and multi-platform first purchases
              // must not stack welcome grants.
              const alreadyWelcomed = await hasLedgerEntry(user.id, 'GRANT', 'welcome');
              if (!alreadyWelcomed) {
                await grantCredits({
                  userId: user.id,
                  amount: grant.amount,
                  type: 'GRANT',
                  reason: 'welcome',
                });
                log.info(`[RC Webhook] Granted ${grant.amount} welcome avatar credits to user ${user.id}`);
              }
            }
          } catch (creditError) {
            // A FAILED pack grant must NOT be marked processed — that would
            // silently eat a real purchase (observed live 2026-10-02: paid
            // credits_3, event processed=true, ledger empty, error visible
            // only on stdout). Record the failure on the WebhookEvent row and
            // leave it unprocessed so a replay can complete the grant.
            const msg = creditError instanceof Error ? creditError.message : String(creditError);
            log.error(`[RevenueCat Webhook] Avatar credit grant failed:`, creditError);
            await markWebhookEventProcessed(buildRevenueCatEventId(event), false, `avatar grant failed: ${msg}`)
              .catch(() => {});
            if (grant.kind === 'pack') return 'retryable';
          }
        }
      }

      // Determine plan type from the AUTHORITATIVE RC products API
      // (`subscription.duration`), falling back to the display name and then
      // the legacy product-id keyword heuristic. Live store ids ("000003" =
      // P1Y yearly, "00002" = P1W weekly, "africa" = weekly-Africa) contain
      // no period keywords, so keyword-only detection mis-filed them as
      // charged_monthly. PRODUCT_CHANGE carries the post-change product in
      // new_product_id when product_id is absent.
      const effectiveProductId = product_id || new_product_id;
      const productMeta = effectiveProductId
        ? (await getRevenueCatProductDurations()).get(effectiveProductId)
        : undefined;
      const planType: string = resolveRevenueCatPlanType(effectiveProductId, productMeta);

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
          subscriptionPlan: effectiveProductId || null,
          subscriptionExpiresAt: expiration_at_ms ? new Date(expiration_at_ms) : null,
          subscriptionPurchasedAt: purchased_at_ms ? new Date(purchased_at_ms) : null,
          revenuecatEntitlements: entitlement_ids,
          revenuecatUserId: app_user_id,
          // Also update plan field for unified subscription checking
          plan: planType as any,
        },
      });
      log.info(`[RevenueCat Webhook] ✅ Granted pro access to user: ${user.id} (Plan: ${planType}, Event: ${type})`);

      // ── PAID INVOICE (F5 fix) ─────────────────────────────────────────────
      // The RC webhook used to update user state only — no SubscriptionInvoice
      // was ever written, so ALL app-store/play-store revenue was invisible to
      // the dashboard's sales APIs. The builder maps RC's price fields (already
      // in MAJOR units of `event.currency`) and product/offering/country to the
      // dashboard's plan naming, uses ISO period dates, and derives a
      // deterministic invoice id (`rc_<event.id|transaction_id>`) so the
      // upsert is idempotent across RC retries. Free trials / $0 promo grants
      // intentionally produce NO invoice (amount 0 would only add noise).
      try {
        const invoice = buildRevenueCatInvoice(event, { id: user.id, email: user.email });
        if (invoice) {
          // `id` is the upsert key — it must NOT appear in the update payload.
          const { id: invoiceId, ...invoiceUpdate } = invoice as unknown as Record<string, unknown>;
          await prisma.subscriptionInvoice.upsert({
            where: { id: invoiceId as any },
            update: invoiceUpdate as any,
            create: invoice as any,
          });
          log.info(
            `[RevenueCat Webhook] 🧾 Invoice ${invoice.id} upserted for ${invoice.email} — ${invoice.amount} ${invoice.currency} (${invoice.product}, ${invoice.billingReason})`,
          );
        } else {
          log.info(`[RevenueCat Webhook] No invoice for ${type} (trial or $0 event)`);
        }
      } catch (invoiceError) {
        // Non-fatal: the entitlement grant above already succeeded; a broken
        // invoice write must not trigger an RC retry that re-runs side effects.
        log.error(`[RevenueCat Webhook] Invoice upsert failed:`, invoiceError);
      }

      // 🎉 Send the Pro-upgrade celebration via the single canonical Expo path.
      // (Previously this dual-sent through OneSignal AND Expo, so users with both
      // channels registered got TWO notifications for one upgrade. OneSignal is
      // being retired — the router + engine are Expo-only now.)
      sendExpoProUpgradeNotification(user.id).catch(err => {
        log.error(`[RevenueCat Webhook] Expo notification failed:`, err);
      });

      // Fire ad conversion tracking events (non-blocking).
      // `decideRevenueCatAdTracking` owns the trial/price branching:
      //   - the price is nullish-coalesced so a genuine $0 trial STAYS $0 (the
      //     old `|| estimate || 9.99` chain fabricated a $9.99 CompletePayment
      //     on Meta/TikTok/X for every free trial), and
      //   - trials are detected from RC's `period_type: 'trial'` — no live
      //     product id contains the word "trial".
      // StartTrial (TikTok-only) fires for $0 trial periods; CompletePayment
      // fires ONLY for real paid amounts (> 0) — $0 non-trial noise (e.g.
      // sandbox renewals) fires nothing.
      const decision = decideRevenueCatAdTracking({
        eventType: type,
        productId: effectiveProductId,
        periodType: period_type,
        price: event.price_in_purchased_currency,
        currency: event.currency,
      });
      const purchaseAmount = decision.amount;
      const currency = decision.currency;
      const transactionId = (event as any).transaction_id;
      const orderId = transactionId || `${type}_${app_user_id}_${Date.now()}`;

      const isTrial = decision.isTrial;
      const isRenewal = type === 'RENEWAL';
      const isTrialStart = decision.isTrialStart;

      if (decision.sendStartTrial) {
        // Trial INITIAL_PURCHASE reports price 0 — sending CompletePayment would
        // log a $0/fabricated conversion AND double-fire the purchase intent.
        // StartTrial (TikTok-only) instead.
        dispatchStartTrialEvent({
          userId: user.id,
          amount: purchaseAmount,
          currency: currency,
          orderId,
          userEmail: user.email,
        }).catch(err => {
          log.error(`[RevenueCat Webhook] StartTrial tracking failed:`, err);
        });
      } else if (decision.sendCompletePayment) {
        // Dispatch to all ad platforms (Meta, TikTok, X)
        // This runs asynchronously and won't block the webhook response
        dispatchPurchaseEvent({
          userId: user.id,
          amount: purchaseAmount,
          currency: currency,
          orderId,
          productName: effectiveProductId || 'Pro Subscription',
          userEmail: user.email,
          userPhone: user.phoneNumber || undefined,
          // Note: IP and user agent not available in webhook context
          // These will be undefined, which is acceptable for CAPI
        }).catch(err => {
          // Log errors but don't fail the webhook
          log.error(`[RevenueCat Webhook] Ad tracking failed:`, err);
        });
      } else {
        log.info(
          `[RevenueCat Webhook] Skipping ad-platform dispatch for ${type} — resolved amount ${purchaseAmount} ${currency} (no real payment)`,
        );
      }

      // Send AppsFlyer subscription event (server-to-server)
      // Determine if this is a trial, subscription, or renewal
      sendAppsFlyerSubscription({
        userId: user.id,
        amount: purchaseAmount,
        currency: currency,
        orderId,
        productName: effectiveProductId || 'Pro Subscription',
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
        product: effectiveProductId || 'Pro Subscription',
        planType,
        countryCode: country_code ?? null,
      }).catch(() => {});

      // "Plan started" transactional email — fire-and-forget, never blocks the
      // webhook. Renewals intentionally don't email (one confirmation per plan
      // start, not per billing cycle); trials and $0 events are skipped with
      // the same decideRevenueCatAdTracking logic that gates the ad platforms.
      const planEmailEndsAt = expiration_at_ms ? new Date(expiration_at_ms) : null;
      if (
        !decision.isTrial &&
        decision.amount > 0 &&
        mapRevenueCatBillingReason(type) !== 'renewal' &&
        planEmailEndsAt
      ) {
        sendPlanStartedEmail({
          userId: user.id,
          email: user.email,
          name: user.name ?? null,
          planLabel:
            planType === 'charged_yearly' ? 'yearly' : planType === 'charged_weekly' ? 'weekly' : 'monthly',
          planEndsAt: planEmailEndsAt,
          source: 'revenuecat',
        }).catch(() => {});
      }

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

      // A cancellation / refund of an old subscription leaves a running XP Pro
      // pass (coins) alone: the pass is not what was cancelled.
      const xpPassRunning = await holdsActiveXpProPass(user.id);
      if (xpPassRunning) {
        log.info(`[RevenueCat Webhook] cancellation for ${user.id} while an XP Pro pass runs — entitlement columns left as they are`);
      } else await prisma.user.update({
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
      // Trial detection mirrors decideRevenueCatAdTracking: RC's period_type
      // ('trial' | 'normal' | 'intro' — live payloads also send 'TRIAL') is
      // authoritative; the product-id keyword check never matched any live id.
      const cancelledDuringTrial =
        String(period_type ?? '').trim().toLowerCase() === 'trial';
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
      // A late EXPIRATION for an old subscription must not end a running XP
      // Pro pass (coins): only the RevenueCat entitlement list is cleared then.
      const xpPassRunning = await holdsActiveXpProPass(user.id);
      await prisma.user.update({
        where: { id: user.id },
        data: xpPassRunning
          ? { revenuecatEntitlements: [] }
          : {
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

    case 'REFUND': {
      // Store refund (Apple/Google). Previously this fell through to the
      // default "unhandled" branch; now it claws back credit-pack credits —
      // a refunded `credits_<n>` pack must return its credits to us. The
      // ledger service floors the balance at 0 and records any shortfall
      // (credits already spent) as auditable debt. Subscription refunds
      // match no credit product → no clawback; access revocation for those
      // stays with CANCELLATION (cancel_reason CUSTOMER_SUPPORT) / EXPIRATION.
      const clawbackAmount = decideAvatarCreditClawback(type, product_id);
      if (clawbackAmount != null) {
        try {
          const { removed, shortfall } = await clawbackCredits({
            userId: user.id,
            amount: clawbackAmount,
            reason: `rc-refund:${product_id}`,
          });
          log.warn(`[RC Webhook] Refund clawback user ${user.id}: removed ${removed}, shortfall ${shortfall} (${product_id})`);
        } catch (creditError) {
          // Non-fatal: a credit-ledger failure must never break the webhook
          // flow (same guard style as the invoice upsert above).
          log.error(`[RevenueCat Webhook] Refund clawback failed:`, creditError);
        }
      }
      return 'processed';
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
      // Subscription history moved between app_user_ids (e.g. an anonymous id
      // merging into a logged-in id). handleRevenueCatTransfer conservatively
      // links the resolved user row to the transferred_to id so future events
      // resolve; it also runs on the no-user path above, which is the more
      // common shape for transfers into not-yet-known users.
      await handleRevenueCatTransfer(event);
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
        ...(product_id ? { value: estimatePriceFromProductId(product_id), currency: 'USD', productId: product_id } : {}),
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

  return 'processed';
}

// ---------------------------------------------------------------------------
// Express handler (exported)
// ---------------------------------------------------------------------------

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
    const outcome = await handleRevenueCatEvent(event);
    if (outcome === 'retryable') {
      // A side effect failed after the fact (lastError already recorded on
      // the row). Leave processed=false so a replay can complete the grant.
      log.warn(
        `[RevenueCat Webhook] Event ${eventId} (${event.type}) had a partial failure — left unprocessed for replay`,
      );
      return;
    }
    if (outcome === 'user_unresolved') {
      // CRITICAL: do NOT mark processed. The app_user_id matches no DB user
      // (e.g. $RCAnonymousID:… purchasers — live paying customers) — the row
      // stays processed=false so a future replay (after TRANSFER linking or
      // the user logging in with a matching id) can pick the event up instead
      // of it being marked processed forever. RC already got its 200 above,
      // so it will not hammer us either way.
      log.warn(
        `[RevenueCat Webhook] Event ${eventId} (${event.type}, app_user_id: ${event.app_user_id}) references an unknown user — left unprocessed (WebhookEvent.processed=false) for future replay`,
      );
      return;
    }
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