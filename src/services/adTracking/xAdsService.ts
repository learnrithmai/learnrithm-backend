/**
 * X (Twitter) Ads Conversions API Service
 *
 * Sends purchase and registration events to X Ads Conversion API.
 * Server-side tracking for X Ads attribution.
 *
 * Documentation: https://developer.x.com/en/docs/x-api/metrics/conversion-api
 */

import crypto from 'crypto';

// Types
interface XAdsEventPayload {
  eventName: string;
  value: number;
  currency: string;
  orderId: string;
  userEmail?: string;
  userPhone?: string;
  userIp?: string;
  userAgent?: string;
  appUserId?: string;
}

interface XAdsResponse {
  success: boolean;
  eventId?: string;
  error?: string;
}

/**
 * Hash data for X Ads (SHA-256, lowercase, trimmed)
 * X requires normalized email for conversion matching
 */
function hashData(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return crypto.createHash('sha256')
    .update(value.toLowerCase().trim())
    .digest('hex');
}

/**
 * Convert to string for X Ads API
 * X expects string values for currency amounts
 * Example: 9.99 → "9.99"
 */
function toCurrencyString(amount: number): string {
  return String(amount);
}

/**
 * Send event to X Ads Conversions API
 *
 * @param payload - Event data to send to X Ads
 * @returns Promise with success status and event ID
 */
export async function sendXEvent(payload: XAdsEventPayload): Promise<XAdsResponse> {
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
    } = payload;

    // Validate required environment variables
    const pixelId = process.env.X_PIXEL_ID;
    const accessToken = process.env.X_ADS_ACCESS_TOKEN;

    if (!pixelId || !accessToken) {
      console.warn('[X Ads CAPI] Missing credentials - skipping event send');
      return { success: false, error: 'Missing X_PIXEL_ID or X_ADS_ACCESS_TOKEN' };
    }

    // Map event names to specific X Ads Event IDs from dashboard
    const eventIdsMap: Record<string, string> = {
      [X_EVENTS.PURCHASE]: process.env.X_PURCHASE_EVENT_ID || 'tw-omy0x-rcot5',
      [X_EVENTS.COMPLETE_REGISTRATION]: process.env.X_REGISTRATION_EVENT_ID || 'tw-omy0x-rcot7',
      [X_EVENTS.DOWNLOAD]: process.env.X_DOWNLOAD_EVENT_ID || X_EVENTS.DOWNLOAD,
      [X_EVENTS.CUSTOM]: process.env.X_CUSTOM_EVENT_ID || X_EVENTS.CUSTOM,
    };

    // Get the specific Event ID for this event type
    const eventId = eventIdsMap[eventName] || eventName;

    // Detect OS type from user agent (fallback to IOS)
    let osType = 'IOS';
    if (userAgent) {
      const ua = userAgent.toLowerCase();
      if (ua.includes('android')) {
        osType = 'ANDROID';
      } else if (ua.includes('iphone') || ua.includes('ipad') || ua.includes('ios')) {
        osType = 'IOS';
      } else if (ua.includes('windows')) {
        osType = 'WINDOWS';
      } else if (ua.includes('mac')) {
        osType = 'MACOS';
      }
    }

    // Build Conversions API payload with proper structure per X Ads documentation
    const capiPayload = {
      conversions: [
        {
          conversion_time: new Date().toISOString(),
          event_id: eventId, // Use dashboard Event ID (e.g., tw-omy0x-rcot5)
          identifiers: [
            { hashed_email: hashData(userEmail) },
            { hashed_phone_number: hashData(userPhone) }, // Use hashed_phone_number, not hashed_device_id
          ],
          value: toCurrencyString(value), // X expects string value
          number_items: 1,
          conversion_id: orderId, // Our unique order ID for deduplication
          description: `Learnrithm ${eventName.toLowerCase()}`,
        },
      ],
    };

    // Debug log the payload
    console.log('[X Ads CAPI] Sending payload:', JSON.stringify(capiPayload, null, 2));

    // Send to X Ads API with correct endpoint
    const url = `https://ads-api.x.com/12/measurement/conversions/${pixelId}`;

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${accessToken}`,
      },
      body: JSON.stringify(capiPayload),
    });

    if (!response.ok) {
      const err = await response.json();
      console.error('[X Ads CAPI] API error:', err);
      return { success: false, error: 'X Ads CAPI failed' };
    }

    const result = await response.json();
    console.log('[X Ads CAPI] ✅ Event sent successfully:', { eventName, eventId, orderId });
    return { success: true, eventId: orderId };

  } catch (error) {
    console.error('[X Ads CAPI] Network/processing error:', error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error'
    };
  }
}

/**
 * X Ads Standard Event Names
 * Use these exact event types for optimal attribution
 */
export const X_EVENTS = {
  PURCHASE: 'PURCHASE',
  DOWNLOAD: 'DOWNLOAD',
  COMPLETE_REGISTRATION: 'COMPLETE_REGISTRATION',
  CUSTOM: 'CUSTOM',
} as const;