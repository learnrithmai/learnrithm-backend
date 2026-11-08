/**
 * Payment Controller
 *
 * Handles payment operations previously performed directly by Frontend API routes:
 * - Polar checkout session creation
 * - Paystack checkout session creation
 * - Polar subscription cancellation
 * - Polar customer portal / billing management
 */

import { Request, Response } from "express";
import { ENV } from "@/validations/envSchema";
import prisma from "@/config/db/prisma";
import logger from "@/utils/chalkLogger";
import { dispatchInitiateCheckoutEvent } from "@/services/adTracking";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface PolarCheckoutResponse {
  id: string;
  url: string;
  customer_email: string;
  product_price_id: string;
  status: string;
}

// Paystack plan configuration.
//
// Plan codes and prices verified against the LIVE Paystack account
// (GET https://api.paystack.co/plan, 2026-09-23) — the previous defaults
// (PLN_monthly_learnrithm / PLN_yearly_learnrithm) do not exist and their
// amounts were 100x too low (₦25/₦250 vs the real ₦2,500/₦25,000):
//   Monthly  ₦2,500   (250000 kobo)   PLN_eyvleu5pikwqa55  interval "monthly"
//   Weekly   ₦5,000   (500000 kobo)   PLN_6qy7kewbeasov6d  interval "weekly"
//   Yearly   ₦25,000  (2500000 kobo)  PLN_vyzugnhn5hionq5  interval "annually"
// (Other live plans — inactive "Discount" weekly ₦10,000 PLN_e6id9c8qf27rrj7
// and USD test plans — are not purchasable here.)
//
// Codes are env-overridable (e.g. a staging Paystack account); amounts are
// informational for tracking — Paystack charges the plan's own amount when
// `plan` is passed to transaction/initialize.
export const PAYSTACK_PLANS: Record<
  string,
  { planCode: string; amount: number; interval: string }
> = {
  monthly: {
    planCode:
      process.env.PAYSTACK_MONTHLY_PLAN_CODE || "PLN_eyvleu5pikwqa55",
    amount: 250000, // NGN kobo → ₦2,500/month
    interval: "monthly",
  },
  weekly: {
    planCode:
      process.env.PAYSTACK_WEEKLY_PLAN_CODE || "PLN_6qy7kewbeasov6d",
    amount: 500000, // NGN kobo → ₦5,000/week
    interval: "weekly",
  },
  yearly: {
    planCode:
      process.env.PAYSTACK_YEARLY_PLAN_CODE || "PLN_vyzugnhn5hionq5",
    amount: 2500000, // NGN kobo → ₦25,000/year
    interval: "annually",
  },
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function getPolarApiUrl(): string {
  return ENV.POLAR_BASE_URL || "https://api.polar.sh";
}

function getPolarApiKey(): string {
  const key = ENV.POLAR_API_KEY || ENV.POLAR_ACCESS_TOKEN;
  if (!key) throw new Error("Polar API key not configured");
  return key;
}

// ---------------------------------------------------------------------------
// 1. POST /checkout  — Create Polar Checkout Session
// ---------------------------------------------------------------------------

export const createPolarCheckout = async (
  req: Request,
  res: Response
): Promise<void> => {
  const user = req.user as { id: string; email: string; name?: string };
  const { planId } = req.body as { planId?: string };

  if (!planId || typeof planId !== "string") {
    res.status(400).json({ error: "Invalid planId provided" });
    return;
  }

  // Validate UUID format
  if (
    !planId.match(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    )
  ) {
    logger.warning(
      "PaymentController",
      `Price ID format warning: ${planId} — ensure you're using real UUIDs from Polar dashboard`
    );
  }

  const polarApiUrl = getPolarApiUrl();
  const polarApiKey = getPolarApiKey();

  // Determine success URL
  const clientUrl = ENV.CLIENT_URL || "https://app.learnrithm.com";
  const successUrl = `${clientUrl}/payment/success?checkoutId={CHECKOUT_ID}`;

  try {
    const response = await fetch(`${polarApiUrl}/v1/checkouts`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${polarApiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        product_id: planId,
        customer_email: user.email,
        success_url: successUrl,
      }),
    });

    if (!response.ok) {
      const errorBody = await response.text();
      logger.error(
        "PaymentController",
        `Polar API error: ${response.status} ${errorBody}`
      );

      if (response.status === 422) {
        try {
          const errorData = JSON.parse(errorBody);
          if (errorData.detail?.[0]?.msg === "Price does not exist.") {
            res.status(422).json({
              error:
                "The price ID does not exist in your Polar account. Check your constants file.",
            });
            return;
          }
        } catch {
          // Ignore parse error
        }
      }

      res
        .status(response.status)
        .json({ error: `Polar API error: ${response.statusText}` });
      return;
    }

    const checkoutData: PolarCheckoutResponse = await response.json();

    logger.success(
      "PaymentController",
      `Created checkout session ${checkoutData.id} for user ${user.email}`
    );

    // TikTok InitiateCheckout — non-blocking, TikTok-only by design
    dispatchInitiateCheckoutEvent({
      userId: user.id,
      userEmail: user.email,
      amount: 0, // Polar price unknown server-side; intent signal
      currency: "USD",
      orderId: checkoutData.id,
      userIp: req.metadata?.ip,
      userAgent: req.metadata?.userAgent,
    }).catch(err => logger.error("PaymentController", `InitiateCheckout tracking failed: ${err}`));

    res.json({
      checkoutUrl: checkoutData.url,
      checkoutId: checkoutData.id,
      planId,
    });
  } catch (error) {
    logger.error(
      "PaymentController",
      `Checkout creation failed: ${error instanceof Error ? error.message : error}`
    );
    res.status(500).json({ error: "Failed to create checkout session" });
  }
};

// ---------------------------------------------------------------------------
// 1b. POST /polar/credit-checkout — tutor credit packs (one-off, international)
// ---------------------------------------------------------------------------
// Nigerians keep the Paystack ₦ flow (the frontend routes them there); this
// endpoint serves everyone else through Polar (merchant-of-record: VAT/sales
// tax handled globally). Product IDs come from POLAR_CREDIT_PACK_PRODUCTS
// (JSON {"10":"uuid","30":"uuid","60":"uuid"}) — Polar prices the packs in
// USD in the dashboard, so the sheet reads live prices from Polar rather
// than duplicating them here.

const POLAR_CREDIT_PACK_PRODUCTS: Record<number, string> = (() => {
  try {
    const parsed = JSON.parse(process.env.POLAR_CREDIT_PACK_PRODUCTS || "") as Record<string, string>;
    const out: Record<number, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      const n = parseInt(k, 10);
      if (n > 0 && typeof v === "string" && v.trim()) out[n] = v.trim();
    }
    return out;
  } catch {
    return {};
  }
})();

const NIGERIA_COUNTRY = "Nigeria";

export const getPolarCreditPacks = async (req: Request, res: Response): Promise<void> => {
  const entries = Object.entries(POLAR_CREDIT_PACK_PRODUCTS);
  if (!entries.length) {
    res.status(503).json({ error: "Credit packs are not available right now." });
    return;
  }
  const polarApiUrl = getPolarApiUrl();
  try {
    let key: string;
    try {
      key = getPolarApiKey();
    } catch {
      res.status(503).json({ error: "Credit packs are not available right now." });
      return;
    }
    // Prices live in the Polar dashboard products — read them live so the
    // sheet can never drift from what checkout actually charges. Best-effort:
    // a price fetch failure degrades that pack to price:null (button without
    // a price) rather than failing the whole list.
    const packs = await Promise.all(
      entries.map(async ([creditsStr, productId]) => {
        let amount: number | null = null;
        let currency: string | null = null;
        try {
          const r = await fetch(`${polarApiUrl}/v1/products/${productId}`, {
            headers: { Authorization: `Bearer ${key}` },
            signal: AbortSignal.timeout(8000),
          });
          if (r.ok) {
            const product = (await r.json()) as {
              prices?: { price_amount?: number; price_currency?: string }[];
            };
            const price = product.prices?.[0];
            if (price?.price_amount != null) {
              amount = price.price_amount; // cents (Polar stores USD cents)
              currency = (price.price_currency || "USD").toUpperCase();
            }
          }
        } catch {
          // degrade per-pack
        }
        return { credits: Number(creditsStr), productId, amount, currency };
      }),
    );
    res.json({ success: true, packs });
  } catch (error) {
    logger.error("PaymentController", `credit packs fetch failed: ${error instanceof Error ? error.message : error}`);
    res.status(500).json({ error: "Failed to load credit packs" });
  }
};

export const createPolarCreditCheckout = async (
  req: Request,
  res: Response
): Promise<void> => {
  const user = req.user as { id: string; email: string; country?: string };

  // Country split: Nigerians pay ₦ via Paystack; Polar USD checkout serves
  // everyone else. Enforced here too (defense in depth — the frontend split
  // is cosmetic).
  if (user.country === NIGERIA_COUNTRY) {
    res.status(400).json({
      error: "Nigerian accounts pay tutor credits in Naira via the Paystack flow.",
      code: "USE_PAYSTACK_FLOW",
    });
    return;
  }

  const credits = Number(req.body?.credits);
  const productId = POLAR_CREDIT_PACK_PRODUCTS[credits];
  if (!productId) {
    res.status(400).json({
      error: "Invalid credit pack",
      supported: Object.keys(POLAR_CREDIT_PACK_PRODUCTS).map(Number),
    });
    return;
  }

  const clientUrl = ENV.CLIENT_URL || "https://app.learnrithm.com";
  const successUrl = `${clientUrl}/payment/success?checkoutId={CHECKOUT_ID}`;

  try {
    const response = await fetch(`${getPolarApiUrl()}/v1/checkouts`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${getPolarApiKey()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        product_id: productId,
        customer_email: user.email,
        success_url: successUrl,
        // Rides the checkout → order payload; the webhook credits the ledger
        // from these (idempotent, and never grants subscription entitlements).
        metadata: {
          userId: user.id,
          credits,
          purpose: "credit_pack",
        },
      }),
    });

    if (!response.ok) {
      const errorBody = await response.text();
      logger.error("PaymentController", `Polar credit checkout error: ${response.status} ${errorBody.slice(0, 300)}`);
      // Surface Polar's own detail (e.g. "product not published") — the
      // admin/owner needs the real reason to fix dashboard-side config.
      res.status(response.status === 422 ? 422 : 502).json({
        error: "Failed to create the credit checkout. Please try again.",
        detail: errorBody.slice(0, 800),
      });
      return;
    }

    const checkoutData: PolarCheckoutResponse = await response.json();
    res.json({
      checkoutUrl: checkoutData.url,
      checkoutId: checkoutData.id,
      credits,
    });
  } catch (error) {
    logger.error("PaymentController", `credit checkout failed: ${error instanceof Error ? error.message : error}`);
    res.status(500).json({ error: "Failed to create the credit checkout" });
  }
};

// ---------------------------------------------------------------------------
// 2. POST /paystack/checkout  — Create Paystack Checkout Session
// ---------------------------------------------------------------------------

export const createPaystackCheckout = async (
  req: Request,
  res: Response
): Promise<void> => {
  const user = req.user as { id: string; email: string };
  const { planType } = req.body as { planType?: string };

  if (!planType || !["monthly", "weekly", "yearly"].includes(planType)) {
    res.status(400).json({ error: "Invalid plan type provided" });
    return;
  }

  const planConfig = PAYSTACK_PLANS[planType];
  const paystackSecretKey = ENV.PAYSTACK_SECRET_KEY;

  if (!paystackSecretKey) {
    res.status(500).json({ error: "Paystack not configured" });
    return;
  }

  const clientUrl = ENV.CLIENT_URL || "https://app.learnrithm.com";
  const serverUrl = ENV.SERVER_URL || "http://localhost:5000";

  // Webhook URL points to the Backend's Paystack webhook endpoint
  const webhookUrl = `${serverUrl}/v2/payment/paystack/webhook`;
  const callbackUrl = `${clientUrl}/payment/success?provider=paystack&planType=${planType}`;

  try {
    const response = await fetch(
      "https://api.paystack.co/transaction/initialize",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${paystackSecretKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          email: user.email,
          amount: planConfig.amount,
          plan: planConfig.planCode,
          callback_url: callbackUrl,
          webhook_url: webhookUrl,
          metadata: {
            userId: user.id,
            planType,
            provider: "paystack",
          },
        }),
      }
    );

    if (!response.ok) {
      const errorData = await response.json();
      throw new Error(
        errorData.message || `Paystack HTTP ${response.status}`
      );
    }

    const data = await response.json();

    if (!data.status) {
      throw new Error(data.message || "Failed to initialize Paystack transaction");
    }

    logger.success(
      "PaymentController",
      `Created Paystack checkout for user ${user.email}, plan: ${planType}`
    );

    // TikTok InitiateCheckout — non-blocking, TikTok-only by design
    dispatchInitiateCheckoutEvent({
      userId: user.id,
      userEmail: user.email,
      amount: planConfig.amount / 100, // kobo → NGN major units
      currency: "NGN",
      orderId: data.data.reference,
      userIp: req.metadata?.ip,
      userAgent: req.metadata?.userAgent,
    }).catch(err => logger.error("PaymentController", `InitiateCheckout tracking failed: ${err}`));

    res.json({
      authorization_url: data.data.authorization_url,
      access_code: data.data.access_code,
      reference: data.data.reference,
      planType,
    });
  } catch (error) {
    logger.error(
      "PaymentController",
      `Paystack checkout failed: ${error instanceof Error ? error.message : error}`
    );
    res
      .status(500)
      .json({ error: "Failed to create Paystack checkout session" });
  }
};

// ---------------------------------------------------------------------------
// 3. POST /cancel  — Cancel Polar Subscription
// ---------------------------------------------------------------------------

export const cancelSubscription = async (
  req: Request,
  res: Response
): Promise<void> => {
  const user = req.user as { id: string; email: string };
  const { subscriptionId, reason } = req.body as {
    subscriptionId?: string;
    reason?: string;
  };

  if (!subscriptionId || typeof subscriptionId !== "string") {
    res.status(400).json({ error: "Invalid subscription ID provided" });
    return;
  }

  const polarApiUrl = getPolarApiUrl();
  const polarApiKey = getPolarApiKey();

  try {
    const response = await fetch(
      `${polarApiUrl}/v1/subscriptions/${subscriptionId}/cancel`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${polarApiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          cancel_at_period_end: true,
          cancellation_reason: reason || "User requested cancellation",
        }),
      }
    );

    if (!response.ok) {
      const errorBody = await response.text();
      logger.error(
        "PaymentController",
        `Polar cancel error: ${response.status} ${errorBody}`
      );

      if (response.status === 404) {
        res.status(404).json({ error: "Subscription not found in Polar" });
        return;
      }
      if (response.status === 400) {
        res.status(400).json({
          error: "Subscription is already canceled or cannot be canceled",
        });
        return;
      }

      res
        .status(response.status)
        .json({ error: `Polar API error: ${response.statusText}` });
      return;
    }

    const cancelData = await response.json();
    logger.success(
      "PaymentController",
      `Canceled subscription ${subscriptionId} for user ${user.email}`
    );

    res.json({
      success: true,
      message: "Subscription cancellation requested successfully",
      canceledAt: new Date().toISOString(),
      data: cancelData,
    });
  } catch (error) {
    logger.error(
      "PaymentController",
      `Subscription cancellation failed: ${error instanceof Error ? error.message : error}`
    );
    res.status(500).json({ error: "Failed to cancel subscription" });
  }
};

// ---------------------------------------------------------------------------
// 4. GET /billing  — Polar Customer Portal / Manage Billing
// ---------------------------------------------------------------------------

export const manageBilling = async (
  req: Request,
  res: Response
): Promise<void> => {
  const user = req.user as { id: string; email: string };

  try {
    // Look up user to get polarCustomerId
    const dbUser = await prisma.user.findUnique({
      where: { id: user.id },
    });

    if (!dbUser) {
      res.status(404).json({ error: "User not found" });
      return;
    }

    // polarCustomerId may exist in MongoDB doc but not in typed Prisma schema
    const polarCustomerId = (dbUser as Record<string, unknown>)
      .polarCustomerId as string | undefined;

    const clientUrl = ENV.CLIENT_URL || "https://app.learnrithm.com";

    if (!polarCustomerId) {
      // No Polar customer ID → redirect to pricing
      res.json({
        redirect: `${clientUrl}/dashboard/pricing?error=no-subscription`,
      });
      return;
    }

    const polarApiUrl = getPolarApiUrl();
    const polarApiKey = getPolarApiKey();

    const response = await fetch(
      `${polarApiUrl}/v1/customer-portal/sessions`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${polarApiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          customer_id: polarCustomerId,
          return_url: `${clientUrl}/dashboard/profile`,
        }),
      }
    );

    if (!response.ok) {
      const errorText = await response.text();
      logger.error(
        "PaymentController",
        `Polar portal error: ${response.status} ${errorText}`
      );
      throw new Error(`Polar API error: ${response.status}`);
    }

    const portalData = await response.json();

    logger.success(
      "PaymentController",
      `Created billing portal session for user ${user.email}`
    );

    // Return the portal URL — Frontend decides whether to redirect or use it
    res.json({ url: portalData.url });
  } catch (error) {
    logger.error(
      "PaymentController",
      `Billing portal failed: ${error instanceof Error ? error.message : error}`
    );
    const clientUrl = ENV.CLIENT_URL || "https://app.learnrithm.com";
    res.json({
      redirect: `${clientUrl}/dashboard/profile?error=billing-portal-failed`,
    });
  }
};
