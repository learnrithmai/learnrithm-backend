/**
 * AppsFlyer Revenue API Service
 *
 * Sends revenue events to AppsFlyer from backend webhooks.
 * This ensures server-side revenue tracking matches client-side events.
 *
 * Documentation: https://dev.appsflyer.com/hc/en-us/articles/360037259055-Server-to-Server-Events
 */

// Types
interface AppsFlyerRevenueEvent {
  userId: string;
  appsflyerId?: string; // AppsFlyer Device ID (mandatory for event attribution)
  eventType: 'af_subscribe' | 'af_renewal' | 'af_purchase' | 'af_trial_started';
  amount: number;
  currency: string;
  orderId: string;
  productName: string;
  userEmail?: string;
  isRenewal?: boolean;
}

interface AppsFlyerResponse {
  success: boolean;
  error?: string;
}

/**
 * Send revenue event to AppsFlyer Server-to-Server API
 *
 * @param payload - Revenue event data to send to AppsFlyer
 * @returns Promise with success status
 */
export async function sendAppsFlyerRevenue(
  payload: AppsFlyerRevenueEvent
): Promise<AppsFlyerResponse> {
  try {
    const {
      userId,
      eventType,
      amount,
      currency,
      orderId,
      productName,
      userEmail,
      isRenewal = false,
    } = payload;

    // Validate AppsFlyer API credentials
    const apiToken = process.env.APPSFLYER_API_TOKEN;
    const appId = process.env.APPSFLYER_APP_ID;

    if (!apiToken || !appId) {
      console.warn('[AppsFlyer API] Missing credentials - skipping event send');
      return { success: false, error: 'Missing AppsFlyer credentials' };
    }

    // Build AppsFlyer Web S2S API v2.0 payload
    const afPayload = {
      event_name: eventType,
      timestamp: Date.now(),
      user_id: {
        customer_user_id: userId,
        appsflyer_id: payload.appsflyerId || `backend_s2s_${userId}_${Date.now()}`, // Required: at least 1 character
      },
      event_value: {
        af_revenue: amount,
        af_currency: currency,
        af_receipt_id: orderId,
        af_quantity: 1,
        product_name: productName,
        is_renewal: isRenewal,
      },
      event_custom_data: {
        email: userEmail || '',
        source: 'revenuecat_webhook',
        order_id: orderId,
      },
    };

    console.log('[AppsFlyer API] Sending revenue event:', JSON.stringify(afPayload, null, 2));

    // Send to AppsFlyer Web S2S API v2.0
    const response = await fetch(`https://events.appsflyer.com/v2.0/s2s/inapps/app/web/${appId}`, {
      signal: AbortSignal.timeout(30000),
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiToken}`,
      },
      body: JSON.stringify(afPayload),
    });

    // AppsFlyer returns plain text "Accepted" for 202, JSON for errors
    let result;
    const contentType = response.headers.get('content-type');

    if (contentType && contentType.includes('application/json')) {
      result = await response.json();
    } else {
      // Plain text response (e.g., "Accepted")
      result = { message: await response.text() };
    }

    if (!response.ok) {
      console.error('[AppsFlyer API] Error:', result);
      return { success: false, error: result.message || 'AppsFlyer API failed' };
    }

    console.log('[AppsFlyer API] ✅ Revenue event sent successfully');
    return { success: true };

  } catch (error) {
    console.error('[AppsFlyer API] Network/processing error:', error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error'
    };
  }
}

/**
 * AppsFlyer Revenue Event Names
 * Use these exact event names for optimal attribution
 */
export const APPSFLYER_REVENUE_EVENTS = {
  SUBSCRIBE: 'af_subscribe',
  RENEWAL: 'af_renewal',
  PURCHASE: 'af_purchase',
  TRIAL_STARTED: 'af_trial_started',
} as const;

/**
 * Send subscription event to AppsFlyer
 */
export async function sendAppsFlyerSubscription(params: {
  userId: string;
  amount: number;
  currency: string;
  orderId: string;
  productName: string;
  userEmail?: string;
  isTrial?: boolean;
  isRenewal?: boolean;
}): Promise<AppsFlyerResponse> {
  const { userId, amount, currency, orderId, productName, userEmail, isTrial, isRenewal } = params;

  let eventType: string = APPSFLYER_REVENUE_EVENTS.SUBSCRIBE;

  if (isTrial) {
    eventType = APPSFLYER_REVENUE_EVENTS.TRIAL_STARTED;
  } else if (isRenewal) {
    eventType = APPSFLYER_REVENUE_EVENTS.RENEWAL;
  }

  return sendAppsFlyerRevenue({
    userId,
    eventType: eventType as any,
    amount,
    currency,
    orderId,
    productName,
    userEmail,
    isRenewal,
  });
}

/**
 * Send purchase event to AppsFlyer
 */
export async function sendAppsFlyerPurchase(params: {
  userId: string;
  amount: number;
  currency: string;
  orderId: string;
  productName: string;
  userEmail?: string;
}): Promise<AppsFlyerResponse> {
  return sendAppsFlyerRevenue({
    userId: params.userId,
    eventType: APPSFLYER_REVENUE_EVENTS.PURCHASE,
    amount: params.amount,
    currency: params.currency,
    orderId: params.orderId,
    productName: params.productName,
    userEmail: params.userEmail,
  });
}
