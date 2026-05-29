/**
 * Meta Conversions API Service
 *
 * Sends purchase and registration events to Meta's Conversions API.
 * Bypasses iOS ATT and ad blockers by sending server-side events.
 *
 * Documentation: https://developers.facebook.com/docs/marketing-api/conversions-api
 */

import crypto from 'crypto';

// Types
interface MetaEventPayload {
  eventName: string;
  value: number;
  currency: string;
  orderId: string;
  userEmail?: string;
  userPhone?: string;
  userIp?: string;
  userAgent?: string;
  appUserId?: string;
  testEventCode?: string;
}

interface MetaCapiResponse {
  success: boolean;
  eventId?: string;
  error?: string;
}

/**
 * Hash data for Meta CAPI (SHA-256, lowercase, trimmed)
 * Meta requires normalized PII for proper event matching
 */
function hashData(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return crypto.createHash('sha256')
    .update(value.toLowerCase().trim())
    .digest('hex');
}

/**
 * Send event to Meta Conversions API
 *
 * @param payload - Event data to send to Meta
 * @returns Promise with success status and event ID
 */
export async function sendMetaEvent(payload: MetaEventPayload): Promise<MetaCapiResponse> {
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
    const pixelId = process.env.META_PIXEL_ID;
    const accessToken = process.env.META_ACCESS_TOKEN;
    const apiVersion = process.env.META_API_VERSION || 'v21.0';

    if (!pixelId || !accessToken) {
      console.warn('[Meta CAPI] Missing credentials - skipping event send');
      return { success: false, error: 'Missing META_PIXEL_ID or META_ACCESS_TOKEN' };
    }

    // Build event time
    const eventTime = Math.floor(Date.now() / 1000);

    // Build CAPI payload with correct action_source
    const capiPayload = {
      data: [
        {
          event_name: eventName,
          event_time: eventTime,
          event_id: orderId, // CRITICAL for deduplication
          action_source: 'website', // Use 'website' for server-side tracking
          user_data: {
            em: hashData(userEmail), // Hashed email
            ph: hashData(userPhone), // Hashed phone
            client_ip_address: userIp,
            client_user_agent: userAgent,
            extern_id: hashData(appUserId), // Hashed internal user ID
          },
          custom_data: {
            currency: currency || 'USD',
            value: value,
            order_id: orderId,
          },
        },
      ],
    };

    // Add test event code if provided (for testing only)
    if (testEventCode) {
      (capiPayload.data[0] as any).test_event_code = testEventCode;
    }

    // Debug log the payload
    console.log('[Meta CAPI] Sending payload:', JSON.stringify(capiPayload, null, 2));

    // Send to Meta API
    const url = `https://graph.facebook.com/${apiVersion}/${pixelId}/events?access_token=${accessToken}`;

    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(capiPayload),
    });

    const result = await response.json();

    if (!response.ok || result.error) {
      console.error('[Meta CAPI] API error:', result.error || result);
      return { success: false, error: result.error?.message || 'Meta CAPI failed' };
    }

    console.log('[Meta CAPI] ✅ Event sent successfully:', { eventName, orderId });
    return { success: true, eventId: orderId };

  } catch (error) {
    console.error('[Meta CAPI] Network/processing error:', error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error'
    };
  }
}

/**
 * Meta Standard Event Names
 * Use these exact event names for optimal attribution
 */
export const META_EVENTS = {
  PURCHASE: 'Purchase',
  COMPLETE_REGISTRATION: 'CompleteRegistration',
  INITIATE_CHECKOUT: 'InitiateCheckout',
  ADD_TO_CART: 'AddToCart',
  LEAD: 'Lead',
  SEARCH: 'Search',
  VIEW_CONTENT: 'ViewContent',
} as const;