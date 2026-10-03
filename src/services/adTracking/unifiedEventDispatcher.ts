/**
 * Unified Ad Event Dispatcher
 *
 * Coordinates sending purchase and registration events to all ad platforms
 * (Meta, TikTok, X, and Firebase for Google Ads).
 *
 * Fires all platforms in parallel - never lets one failure block others.
 * Non-blocking design ensures purchase completion is never delayed by ad tracking.
 */

import { sendMetaEvent, META_EVENTS } from './metaCapiService';
import { sendTikTokEvent, TIKTOK_EVENTS } from './tiktokEventsService';
import { sendXEvent, X_EVENTS } from './xAdsService';

// Types
interface PurchaseEventData {
  userId: string;
  amount: number;
  currency: string;
  orderId: string;
  productName: string;
  userEmail?: string;
  userPhone?: string;
  userIp?: string;
  userAgent?: string;
}

interface RegistrationEventData {
  userId: string;
  userEmail?: string;
  userIp?: string;
  userAgent?: string;
}

/**
 * Dispatch purchase event to all ad platforms
 *
 * Sends purchase events to Meta, TikTok, and X in parallel.
 * Firebase/Google handled separately via frontend SDK.
 *
 * @param eventData - Purchase event data
 * @returns Promise that resolves when all platforms complete
 */
export async function dispatchPurchaseEvent(eventData: PurchaseEventData): Promise<void> {
  const {
    userId,
    amount,
    currency,
    orderId,
    productName,
    userEmail,
    userPhone,
    userIp,
    userAgent,
  } = eventData;

  console.log('[Ad Event Dispatcher] 🚀 Dispatching purchase event:', {
    userId,
    amount,
    currency,
    orderId,
    productName,
  });

  // Fire all platforms in parallel - Promise.allSettled ensures all complete
  const results = await Promise.allSettled([
    // Meta CAPI
    sendMetaEvent({
      eventName: META_EVENTS.PURCHASE,
      value: amount,
      currency,
      orderId,
      userEmail,
      userPhone,
      userIp,
      userAgent,
      appUserId: userId,
    }),

    // TikTok Events API
    sendTikTokEvent({
      eventName: TIKTOK_EVENTS.COMPLETE_PAYMENT,
      value: amount,
      currency,
      orderId,
      userEmail,
      userPhone,
      userIp,
      userAgent,
      appUserId: userId,
    }),

    // X Ads CAPI
    sendXEvent({
      eventName: X_EVENTS.PURCHASE,
      value: amount,
      currency,
      orderId,
      userEmail,
      userPhone,
      userIp,
      userAgent,
      appUserId: userId,
    }),
  ]);

  // Log results for monitoring (non-blocking)
  const platforms = ['Meta', 'TikTok', 'X'];
  results.forEach((result, index) => {
    const platform = platforms[index];
    if (result.status === 'fulfilled') {
      console.log(`[Ad Event Dispatcher] ✅ ${platform} CAPI success`);
    } else {
      console.error(`[Ad Event Dispatcher] ❌ ${platform} CAPI failed:`, result.reason);
      // Note: Failures are logged but don't affect user experience
      // Consider sending to error monitoring (Sentry, etc.)
    }
  });

  console.log('[Ad Event Dispatcher] ✅ Purchase event dispatch complete');
}

/**
 * Dispatch registration event to all ad platforms
 *
 * Sends registration (complete signup) events to Meta, TikTok, and X.
 * Tracks new user acquisitions for attribution.
 *
 * @param eventData - Registration event data
 * @returns Promise that resolves when all platforms complete
 */
export async function dispatchRegistrationEvent(eventData: RegistrationEventData): Promise<void> {
  const { userId, userEmail, userIp, userAgent } = eventData;

  console.log('[Ad Event Dispatcher] 🚀 Dispatching registration event:', { userId });

  // Generate unique order ID for registration event
  const orderId = `registration_${userId}_${Date.now()}`;

  // Fire all platforms in parallel
  const results = await Promise.allSettled([
    // Meta CAPI - CompleteRegistration event
    sendMetaEvent({
      eventName: META_EVENTS.COMPLETE_REGISTRATION,
      value: 0, // Registration has no monetary value
      currency: 'USD',
      orderId,
      userEmail,
      userIp,
      userAgent,
      appUserId: userId,
    }),

    // TikTok Events API - CompleteRegistration event
    sendTikTokEvent({
      eventName: TIKTOK_EVENTS.COMPLETE_REGISTRATION,
      value: 0,
      currency: 'USD',
      orderId,
      userEmail,
      userIp,
      userAgent,
      appUserId: userId,
    }),

    // X Ads - CompleteRegistration event
    sendXEvent({
      eventName: X_EVENTS.COMPLETE_REGISTRATION,
      value: 0,
      currency: 'USD',
      orderId,
      userEmail,
      userIp,
      userAgent,
      appUserId: userId,
    }),
  ]);

  // Log results for monitoring
  const platforms = ['Meta', 'TikTok', 'X'];
  results.forEach((result, index) => {
    const platform = platforms[index];
    if (result.status === 'fulfilled') {
      console.log(`[Ad Event Dispatcher] ✅ ${platform} registration success`);
    } else {
      console.error(`[Ad Event Dispatcher] ❌ ${platform} registration failed:`, result.reason);
    }
  });

  console.log('[Ad Event Dispatcher] ✅ Registration event dispatch complete');
}

/**
 * Dispatch download/install event to all ad platforms
 *
 * Tracks app installs for user acquisition attribution.
 * Can be called on first app open after install.
 *
 * @param eventData - Download event data
 * @returns Promise that resolves when all platforms complete
 */
export async function dispatchDownloadEvent(eventData: RegistrationEventData): Promise<void> {
  const { userId, userEmail, userIp, userAgent } = eventData;

  console.log('[Ad Event Dispatcher] 🚀 Dispatching download event:', { userId });

  // Generate unique order ID for download event
  const orderId = `install_${userId}_${Date.now()}`;

  // Fire all platforms in parallel
  const results = await Promise.allSettled([
    // Meta CAPI - Lead event (used for app installs)
    sendMetaEvent({
      eventName: META_EVENTS.LEAD,
      value: 0,
      currency: 'USD',
      orderId,
      userEmail,
      userIp,
      userAgent,
      appUserId: userId,
    }),

    // X Ads - Download event
    sendXEvent({
      eventName: X_EVENTS.DOWNLOAD,
      value: 0,
      currency: 'USD',
      orderId,
      userEmail,
      userIp,
      userAgent,
      appUserId: userId,
    }),
  ]);

  // Log results for monitoring
  const platforms = ['Meta', 'X'];
  results.forEach((result, index) => {
    const platform = platforms[index];
    if (result.status === 'fulfilled') {
      console.log(`[Ad Event Dispatcher] ✅ ${platform} download success`);
    } else {
      console.error(`[Ad Event Dispatcher] ❌ ${platform} download failed:`, result.reason);
    }
  });

  console.log('[Ad Event Dispatcher] ✅ Download event dispatch complete');
}

// ---------------------------------------------------------------------------
// TikTok-only mid-funnel dispatchers
//
// Deliberately TikTok-only: Meta and X reporting must not silently gain new
// event traffic — that changes their optimization. Revisit deliberately.
// ---------------------------------------------------------------------------

interface MidFunnelEventData {
  userId: string;
  userEmail?: string;
  userIp?: string;
  userAgent?: string;
}

interface TrialEventData extends MidFunnelEventData {
  amount: number;
  currency: string;
  orderId: string;
  userPhone?: string;
}

/** StartTrial — RC INITIAL_PURCHASE on a trial product (sent INSTEAD of CompletePayment). */
export async function dispatchStartTrialEvent(d: TrialEventData): Promise<void> {
  const results = await Promise.allSettled([
    // Meta CAPI — StartTrial as a custom event. Previously TikTok-only, which
    // made trial starts invisible to Meta's ad algorithm (it only saw the
    // rare late PURCHASE on paid conversion). Meta optimizes better with
    // mid-funnel signals; value is the trial's actual price (typically 0).
    sendMetaEvent({
      eventName: META_EVENTS.START_TRIAL,
      value: d.amount,
      currency: d.currency,
      orderId: d.orderId,
      userEmail: d.userEmail,
      userPhone: d.userPhone,
      userIp: d.userIp,
      userAgent: d.userAgent,
      appUserId: d.userId,
    }),

    // TikTok Events API
    sendTikTokEvent({
      eventName: TIKTOK_EVENTS.START_TRIAL,
      value: d.amount,
      currency: d.currency,
      orderId: d.orderId,
      userEmail: d.userEmail,
      userIp: d.userIp,
      userAgent: d.userAgent,
      appUserId: d.userId,
    }),
  ]);
  logTikTokOnlyResult(results, 'StartTrial');
}

/** InitiateCheckout — Polar/Paystack checkout session created. */
export async function dispatchInitiateCheckoutEvent(d: TrialEventData): Promise<void> {
  const results = await Promise.allSettled([
    sendTikTokEvent({
      eventName: TIKTOK_EVENTS.INITIATE_CHECKOUT,
      value: d.amount,
      currency: d.currency,
      orderId: d.orderId,
      userEmail: d.userEmail,
      userIp: d.userIp,
      userAgent: d.userAgent,
      appUserId: d.userId,
    }),
  ]);
  logTikTokOnlyResult(results, 'InitiateCheckout');
}

/** ViewContent — course opened. value/currency omitted (non-commerce). */
export async function dispatchViewContentEvent(
  d: MidFunnelEventData & { contentId: string; contentName?: string; url?: string },
): Promise<void> {
  const results = await Promise.allSettled([
    sendTikTokEvent({
      eventName: TIKTOK_EVENTS.VIEW_CONTENT,
      eventId: `view_${d.contentId}_${d.userId}`,
      contentId: d.contentId,
      contentName: d.contentName,
      url: d.url,
      userEmail: d.userEmail,
      userIp: d.userIp,
      userAgent: d.userAgent,
      appUserId: d.userId,
    }),
  ]);
  logTikTokOnlyResult(results, 'ViewContent');
}

/** Search — topic submitted for AI course generation. */
export async function dispatchSearchEvent(
  d: MidFunnelEventData & { searchString: string },
): Promise<void> {
  const results = await Promise.allSettled([
    sendTikTokEvent({
      eventName: TIKTOK_EVENTS.SEARCH,
      eventId: `search_${d.userId}_${Date.now()}`,
      searchString: d.searchString,
      userEmail: d.userEmail,
      userIp: d.userIp,
      userAgent: d.userAgent,
      appUserId: d.userId,
    }),
  ]);
  logTikTokOnlyResult(results, 'Search');
}

// AddToCart 24h per-user guard. Single-instance deployment (max_instances: 1)
// makes an in-memory map sound; deterministic event_id dedups across restarts.
const addToCartLastSent = new Map<string, number>();
const ADD_TO_CART_COOLDOWN_MS = 24 * 60 * 60 * 1000;

/** AddToCart — paywall impression (purchase intent). Max once per user per 24h. */
export async function dispatchAddToCartEvent(
  d: MidFunnelEventData & { value?: number; currency?: string; productId?: string },
): Promise<void> {
  const last = addToCartLastSent.get(d.userId);
  if (last && Date.now() - last < ADD_TO_CART_COOLDOWN_MS) return;
  addToCartLastSent.set(d.userId, Date.now());

  const day = new Date().toISOString().slice(0, 10);
  const results = await Promise.allSettled([
    sendTikTokEvent({
      eventName: TIKTOK_EVENTS.ADD_TO_CART,
      eventId: `paywall_${d.userId}_${day}`,
      ...(d.value !== undefined ? { value: d.value, currency: d.currency || 'USD' } : {}),
      ...(d.productId ? { contentId: d.productId, contentName: d.productId } : {}),
      userEmail: d.userEmail,
      userIp: d.userIp,
      userAgent: d.userAgent,
      appUserId: d.userId,
    }),
  ]);
  logTikTokOnlyResult(results, 'AddToCart');
}

function logTikTokOnlyResult(results: PromiseSettledResult<unknown>[], label: string): void {
  results.forEach((result) => {
    if (result.status === 'fulfilled') {
      console.log(`[Ad Event Dispatcher] ✅ TikTok ${label} success`);
    } else {
      console.error(`[Ad Event Dispatcher] ❌ TikTok ${label} failed:`, result.reason);
    }
  });
}