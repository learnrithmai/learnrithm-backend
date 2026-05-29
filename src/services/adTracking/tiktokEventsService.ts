/**
 * TikTok Events API Service
 *
 * Sends purchase and registration events to TikTok's Events API.
 * Server-side tracking for better attribution accuracy.
 *
 * Documentation: https://developers.tiktok.com/doc/marketing-api/events-api/
 */

import crypto from 'crypto';

// Types
interface TikTokEventPayload {
  eventName: string;
  value: number | string;
  currency: string;
  orderId: string;
  userEmail?: string;
  userPhone?: string;
  userIp?: string;
  userAgent?: string;
  appUserId?: string;
  testEventCode?: string;
}

interface TikTokEventsResponse {
  success: boolean;
  eventId?: string;
  error?: string;
}

/**
 * Hash data for TikTok Events API (SHA-256, lowercase, trimmed)
 * TikTok requires normalized PII for event matching
 */
function hashData(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return crypto.createHash('sha256')
    .update(value.toLowerCase().trim())
    .digest('hex');
}

/**
 * Send event to TikTok Events API
 *
 * @param payload - Event data to send to TikTok
 * @returns Promise with success status and event ID
 */
export async function sendTikTokEvent(payload: TikTokEventPayload): Promise<TikTokEventsResponse> {
  try {
    const {
      eventName,
      value,
      currency,
      orderId,
      userEmail,
      userPhone,
      userIp,
      userAgent,
      appUserId,
      testEventCode,
    } = payload;

    // Validate required environment variables
    const pixelCode = process.env.TIKTOK_PIXEL_ID;
    const accessToken = process.env.TIKTOK_ACCESS_TOKEN;

    if (!pixelCode || !accessToken) {
      console.warn('[TikTok Events] Missing credentials - skipping event send');
      return { success: false, error: 'Missing TIKTOK_PIXEL_ID or TIKTOK_ACCESS_TOKEN' };
    }

    // Build Events API payload
    const eventsPayload = {
      pixel_code: pixelCode,
      event: eventName,
      event_id: orderId, // For deduplication
      timestamp: new Date().toISOString(),
      context: {
        user_agent: userAgent,
        ip: userIp,
        user: {
          email: hashData(userEmail),
          phone_number: hashData(userPhone),
          external_id: hashData(appUserId),
        },
      },
      properties: {
        currency: currency || 'USD',
        value: String(value), // TikTok expects string value
        order_id: orderId,
        content_type: 'product',
      },
    };

    // Add test event code if provided
    if (testEventCode) {
      (eventsPayload as any).test_event_code = testEventCode;
    }

    // Send to TikTok API
    const url = 'https://business-api.tiktok.com/open_api/v1.3/event/track/';

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Access-Token': accessToken,
      },
      body: JSON.stringify(eventsPayload),
    });

    const result = await response.json();

    // TikTok returns code: 0 for success
    if (result.code !== 0) {
      console.error('[TikTok Events] API error:', result);
      return { success: false, error: result.message || 'TikTok Events API failed' };
    }

    console.log('[TikTok Events] ✅ Event sent successfully:', { eventName, orderId });
    return { success: true, eventId: orderId };

  } catch (error) {
    console.error('[TikTok Events] Network/processing error:', error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error'
    };
  }
}

/**
 * TikTok Standard Event Names
 * Use these exact event names for optimal attribution
 */
export const TIKTOK_EVENTS = {
  COMPLETE_PAYMENT: 'CompletePayment',
  DOWNLOAD: 'Download',
  COMPLETE_REGISTRATION: 'CompleteRegistration',
  INITIATE_CHECKOUT: 'InitiateCheckout',
  ADD_TO_CART: 'AddToCart',
  SEARCH: 'Search',
  VIEW_CONTENT: 'ViewContent',
} as const;