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
 * RFC 3986 percent-encoding (what X's OAuth 1.0a signature spec requires —
 * encodeURIComponent alone leaves !'()* unencoded)
 */
function rfc3986Encode(str: string): string {
  return encodeURIComponent(str)
    .replace(/!/g, '%21')
    .replace(/'/g, '%27')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
    .replace(/\*/g, '%2A');
}

/**
 * Build an OAuth 1.0a (HMAC-SHA1) Authorization header for the X Ads API.
 * The Ads API rejects Bearer tokens on /measurement endpoints — requests
 * must be signed with the app's consumer key/secret + user access token/secret
 * (all from developer.x.com → Projects & Apps → Keys and tokens).
 */
function oauth1Header(method: string, url: string): string {
  const consumerKey = process.env.X_ADS_CONSUMER_KEY!;
  const consumerSecret = process.env.X_ADS_CONSUMER_SECRET!;
  const accessToken = process.env.X_ADS_ACCESS_TOKEN!;
  const accessTokenSecret = process.env.X_ADS_ACCESS_TOKEN_SECRET!;

  const oauthParams: Record<string, string> = {
    oauth_consumer_key: consumerKey,
    oauth_nonce: crypto.randomBytes(16).toString('hex'),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: Math.floor(Date.now() / 1000).toString(),
    oauth_token: accessToken,
    oauth_version: '1.0',
  };

  // Signature base string: METHOD&encoded_url&encoded(sorted params).
  // JSON bodies are not part of the signature (only form-encoded bodies are).
  const paramString = Object.keys(oauthParams)
    .sort()
    .map(k => `${rfc3986Encode(k)}=${rfc3986Encode(oauthParams[k])}`)
    .join('&');
  const baseString = `${method}&${rfc3986Encode(url)}&${rfc3986Encode(paramString)}`;

  const signingKey = `${rfc3986Encode(consumerSecret)}&${rfc3986Encode(accessTokenSecret)}`;
  const signature = crypto
    .createHmac('sha1', signingKey)
    .update(baseString)
    .digest('base64');

  const headerParams: Record<string, string> = { ...oauthParams, oauth_signature: signature };
  return 'OAuth ' + Object.keys(headerParams)
    .sort()
    .map(k => `${rfc3986Encode(k)}="${rfc3986Encode(headerParams[k])}"`)
    .join(', ');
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
    } = payload;

    // Validate required environment variables (OAuth 1.0a needs all four)
    const hasOAuth1 = ['X_ADS_CONSUMER_KEY', 'X_ADS_CONSUMER_SECRET', 'X_ADS_ACCESS_TOKEN', 'X_ADS_ACCESS_TOKEN_SECRET']
      .every(k => process.env[k]);

    if (!hasOAuth1) {
      console.warn('[X Ads CAPI] Missing OAuth 1.0a credentials - skipping event send');
      return { success: false, error: 'Missing X_ADS_CONSUMER_KEY/SECRET or X_ADS_ACCESS_TOKEN/SECRET' };
    }

    // Map event names to specific X Ads Event IDs from dashboard
    const eventIdsMap: Record<string, string> = {
      [X_EVENTS.PURCHASE]: process.env.X_PURCHASE_EVENT_ID || 'tw-ot3py-ot3q5',
      [X_EVENTS.COMPLETE_REGISTRATION]: process.env.X_REGISTRATION_EVENT_ID || 'tw-ot3py-ot3q1',
      [X_EVENTS.DOWNLOAD]: process.env.X_DOWNLOAD_EVENT_ID || 'tw-ot3py-ot3q2',
      [X_EVENTS.CUSTOM]: process.env.X_CUSTOM_EVENT_ID || X_EVENTS.CUSTOM,
    };

    // Get the specific Event ID for this event type
    const fullEventId = eventIdsMap[eventName] || eventName;

    // Event IDs follow X's tw-{pixel_id}-{event_id} convention.
    // The pixel in the endpoint URL must match the pixel the event belongs to,
    // so derive it from the event ID rather than a single global X_PIXEL_ID
    // (events from different pixels would otherwise 404/attribute to nothing).
    let pixelId = process.env.X_PIXEL_ID;
    const twMatch = /^tw-([a-z0-9]+)-([a-z0-9]+)$/i.exec(fullEventId);
    if (twMatch) {
      pixelId = twMatch[1]; // URL path needs the bare pixel ID, not the tw- prefix
    }

    if (!pixelId) {
      console.warn('[X Ads CAPI] Could not determine pixel ID - skipping event send');
      return { success: false, error: 'Missing pixel ID' };
    }

    // Body carries only the event half of the ID
    const eventId = twMatch ? twMatch[2] : fullEventId;

    // Build Conversions API payload with proper structure per X Ads documentation.
    // Identifiers: only include what we actually have — an undefined hashed_email
    // entry could be rejected or hurt matching, and X requires ≥1 identifier.
    const identifiers: Record<string, string>[] = [];
    const hashedEmail = hashData(userEmail);
    if (hashedEmail) identifiers.push({ hashed_email: hashedEmail });
    const hashedPhone = hashData(userPhone);
    if (hashedPhone) identifiers.push({ hashed_phone_number: hashedPhone });

    const capiPayload = {
      conversions: [
        {
          conversion_time: new Date().toISOString(),
          event_id: eventId, // Event half of the dashboard ID (e.g., ot3q1)
          identifiers,
          value: toCurrencyString(value), // X expects string value
          number_items: 1,
          conversion_id: orderId, // Our unique order ID for deduplication
          description: `Learnrithm ${eventName.toLowerCase()}`,
        },
      ],
    };

    // Debug log the payload
    console.log('[X Ads CAPI] Sending to pixel', pixelId, 'payload:', JSON.stringify(capiPayload, null, 2));

    // Send to X Ads API with correct endpoint
    const url = `https://ads-api.x.com/12/measurement/conversions/${pixelId}`;

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        // Ads API /measurement endpoints require OAuth 1.0a request signing
        'Authorization': oauth1Header('POST', url),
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