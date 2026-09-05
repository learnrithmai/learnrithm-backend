// src/services/adTracking/tiktokEventsService.ts
/**
 * TikTok Events API Service (Events API 2.0 payload on the v1.3 endpoint)
 *
 * Server-side conversion tracking for TikTok. The payload MUST be the 2.0
 * shape — { event_source: "web", event_source_id, data: [...] } — the legacy
 * 1.0 /pixel/track/ body (pixel_code, ISO timestamp, context) is rejected
 * by /open_api/v1.3/event/track/.
 *
 * Docs: https://business-api.tiktok.com/portal/docs/setup-guide-for-web/v1.3
 */

import { hashEmail, hashPhone, hashExternalId } from './pii';

// Types
interface TikTokEventPayload {
  eventName: string;
  /** Numeric value. Omit for non-commerce events (Search, ViewContent). */
  value?: number;
  currency?: string;
  /** Commerce dedup/order id. Omit for non-commerce events. */
  orderId?: string;
  /** Explicit event_id when no orderId (deterministic where possible). */
  eventId?: string;
  userEmail?: string;
  userPhone?: string;
  userIp?: string;
  userAgent?: string;
  /** Internal user id — hashed as external_id. */
  userId?: string;
  appUserId?: string; // legacy alias for userId, kept for dispatcher compat
  contentName?: string;
  contentId?: string;
  searchString?: string;
  /** Page URL; defaults to CLIENT_URL-based screen path. */
  url?: string;
  ttclid?: string;
  testEventCode?: string;
}

interface TikTokEventsResponse {
  success: boolean;
  eventId?: string;
  error?: string;
}

const TIKTOK_EVENTS_API_URL = 'https://business-api.tiktok.com/open_api/v1.3/event/track/';

/**
 * Send one event to TikTok Events API (2.0 shape).
 */
export async function sendTikTokEvent(payload: TikTokEventPayload): Promise<TikTokEventsResponse> {
  try {
    const {
      eventName, value, currency, orderId, eventId,
      userEmail, userPhone, userIp, userAgent,
      userId, appUserId, contentName, contentId, searchString, url, ttclid,
      testEventCode,
    } = payload;

    const pixelCode = process.env.TIKTOK_PIXEL_ID;
    const accessToken = process.env.TIKTOK_ACCESS_TOKEN;

    if (!pixelCode || !accessToken) {
      console.warn('[TikTok Events] Missing credentials - skipping event send');
      return { success: false, error: 'Missing TIKTOK_PIXEL_ID or TIKTOK_ACCESS_TOKEN' };
    }

    const externalId = userId ?? appUserId;
    // Every event needs an event_id for dedup; synthesize one if none supplied.
    const resolvedEventId = eventId ?? orderId ?? `evt_${externalId ?? 'anon'}_${Date.now()}`;

    const pageUrl = url
      ?? `${process.env.CLIENT_URL || 'https://app.learnrithm.com'}`;

    // properties: commerce fields only when value/currency provided
    const properties: Record<string, unknown> = {
      content_type: 'product',
    };
    if (contentId) properties.content_id = contentId;
    if (contentName) properties.content_name = contentName;
    if (searchString) properties.search_string = searchString;
    if (value !== undefined) {
      properties.value = value; // number — TikTok rejects strings
      properties.currency = currency || 'USD';
    }
    if (orderId) properties.order_id = orderId;
    if (contentId) {
      properties.contents = [{
        content_id: contentId,
        content_name: contentName,
        ...(value !== undefined ? { price: value, quantity: 1 } : {}),
      }];
    }

    const user: Record<string, string> = {};
    const email = hashEmail(userEmail); if (email) user.email = email;
    const phone = hashPhone(userPhone); if (phone) user.phone = phone; // "phone", NOT "phone_number"
    const ext = hashExternalId(externalId); if (ext) user.external_id = ext;
    if (userIp) user.ip = userIp;               // raw, unhashed
    if (userAgent) user.user_agent = userAgent; // raw, unhashed
    if (ttclid) user.ttclid = ttclid;

    const body: Record<string, unknown> = {
      event_source: 'web',
      event_source_id: pixelCode,
      data: [{
        event: eventName,
        event_time: Math.floor(Date.now() / 1000), // UNIX SECONDS, UTC
        event_id: resolvedEventId,
        user,
        page: { url: pageUrl }, // required by spec
        properties,
      }],
    };
    if (testEventCode ?? process.env.TIKTOK_TEST_EVENT_CODE) {
      body.test_event_code = testEventCode ?? process.env.TIKTOK_TEST_EVENT_CODE;
    }

    const response = await fetch(TIKTOK_EVENTS_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Access-Token': accessToken,
      },
      body: JSON.stringify(body),
    });

    const result = await response.json();
    // TikTok returns HTTP 200 even for validation errors; code !== 0 = failure
    if (result.code !== 0) {
      console.error('[TikTok Events] API error:', result);
      return { success: false, error: result.message || 'TikTok Events API failed' };
    }

    console.log('[TikTok Events] ✅ Event sent successfully:', { eventName, eventId: resolvedEventId });
    return { success: true, eventId: resolvedEventId };

  } catch (error) {
    console.error('[TikTok Events] Network/processing error:', error);
    return { success: false, error: error instanceof Error ? error.message : 'Unknown error' };
  }
}

/**
 * TikTok Standard Event Names (web event source).
 * DOWNLOAD intentionally omitted — it is an app-source event and registers
 * as a weak custom event when sent with event_source: "web".
 */
export const TIKTOK_EVENTS = {
  COMPLETE_PAYMENT: 'CompletePayment',
  COMPLETE_REGISTRATION: 'CompleteRegistration',
  START_TRIAL: 'StartTrial',
  INITIATE_CHECKOUT: 'InitiateCheckout',
  ADD_TO_CART: 'AddToCart',
  SEARCH: 'Search',
  VIEW_CONTENT: 'ViewContent',
} as const;
