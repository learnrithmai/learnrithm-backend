import logger from "./chalkLogger";
import prisma from "@/config/db/prisma";
import type { Prisma, User, Subscription } from "@prisma/client";

/** Subset of User fields needed for subscription checks — accepts both full and select-query users. */
export type SafeUser = Pick<User,
  | "id" | "email" | "isPro" | "plan"
  | "revenuecatEntitlements" | "revenuecatUserId"
  | "subscriptionStatus" | "subscriptionPlan"
  | "subscriptionExpiresAt" | "subscriptionPurchasedAt"
>;

// Types for unified subscription checking
type SubscriptionSource = "revenuecat" | "polar" | "paystack" | "none";
type UnifiedSubscriptionStatus = {
  isPro: boolean;
  source: SubscriptionSource;
  plan: string | null;
  expiresAt: Date | null;
  status: string;
  details: Record<string, unknown>;
};


// Logging payment information function
type dataType = {
  email?: string;
  trialEndsAt?: string;
  cardBrand?: string;
  cardLastFour?: string;
  subscriptionStartAt?: string;
  subscriptionRenewsAt?: string;
  status?: string;
}

export async function logPaymentMsg(data: dataType, type: string): Promise<void> {
  switch (type) {
    case 'subscription_created':
      logger.success(
        type,
        `New subscription successfully created for user ${data.email}.
- Trial period ends: ${data.trialEndsAt}
- Payment method: ${data.cardBrand} (ending in ${data.cardLastFour})
- Subscription start: ${data.subscriptionStartAt}
- Next renewal scheduled at: ${data.subscriptionRenewsAt}`
      );
      break;

    case 'subscription_updated':
      logger.info(
        type,
        `Subscription for user ${data.email} has been updated.
- Updated status: ${data.status}
- Trial period now ends: ${data.trialEndsAt}
- Upcoming renewal: ${data.subscriptionRenewsAt}`
      );
      break;

    case 'subscription_cancelled':
      logger.warning(
        type,
        `Subscription for user ${data.email} has been cancelled.
Please verify the cancellation details and ensure appropriate follow-up if necessary.`
      );
      break;

    case 'subscription_expired':
      logger.warning(
        type,
        `Subscription for user ${data.email} has expired.
The subscription period concluded on ${data.trialEndsAt}. Consider reaching out to the user for possible renewal options.`
      );
      break;

    case 'subscription_payment_success':
      logger.success(
        type,
        `Payment processed successfully for user ${data.email}.
The subscription has been renewed without issues.`
      );
      break;

    case 'subscription_payment_failed':
      logger.error(
        type,
        `Payment failure detected for user ${data.email}.
Please review the payment method and notify the user to update their billing details.`
      );
      break;

    case 'subscription_payment_refunded':
      logger.info(
        type,
        `Payment refund issued for user ${data.email}.
The refunded amount has been processed and reversed accordingly.`
      );
      break;

    default:
      logger.debug(
        'logPaymentMsg',
        `Unhandled event type: ${type}. Received data: ${JSON.stringify(data)}`
      );
      break;
  }
}


type ProductType =
  | "Yearly Plan Africa"
  | "Monthly Plan Africa"
  | "Weekly Plan Africa"
  | "Yearly Plan Asia"
  | "Monthly Plan Asia"
  | "Weekly Plan Asia"
  | "Yearly Plan Global"
  | "Monthly Plan Global"
  | "Weekly Plan Global"
  | "Yearly Plan"
  | "Monthly Plan"
  | "Weekly Plan";

type PromisedPlan =
  | "trial_yearly"
  | "trial_monthly"
  | "trial_weekly"
  | "charged_yearly"
  | "charged_monthly"
  | "charged_weekly";

/**
 * Returns a formatted plan identifier based on the product type and trial status.
 * The function dynamically extracts the billing period (Yearly, Monthly, Weekly)
 * from the product string and prepends either "trial_" or "charged_" accordingly.
 *
 * @param product - The product type string.
 * @param onTrial - Boolean indicating if the plan is a trial.
 * @returns A string representing the promised plan.
 * @throws Error if the product type does not start with a recognized billing period.
 */
export function formattedPlan(
  product: ProductType | string,
  onTrial: boolean
): PromisedPlan | string {
  // Extract the billing period by taking the first word and converting it to lowercase.
  const parts = product.split(" ");
  let period = parts[0].toLowerCase();

  // If the first part is "charged" or "trial", split on "_" and take the second part
  if (period === "charged" || period === "trial") {
    const subParts = product.split("_");
    if (subParts.length > 1) {
      period = subParts[1].toLowerCase();
    }
  }

  if (!["yearly", "monthly", "weekly"].includes(period)) {
    // Fallback: try to extract from the end or other patterns
    const possiblePeriods = ["yearly", "monthly", "weekly"];
    for (const p of possiblePeriods) {
      if (product.toLowerCase().includes(p)) {
        period = p;
        break;
      }
    }
    if (!possiblePeriods.includes(period)) {
      throw new Error("Invalid product type: unrecognized billing period");
    }
  }

  const prefix = onTrial ? "trial" : "charged";
  return `${prefix}_${period}` as PromisedPlan;
}

/**
 * Unified Subscription Checker
 *
 * Checks subscription status across ALL payment providers (RevenueCat, Polar, Paystack)
 * and returns the most favorable status for the user.
 *
 * Priority: RevenueCat > Polar/Paystack (based on recency and user experience)
 *
 * @param user - User object from database
 * @param subscriptions - Array of Subscription records (optional, fetched if not provided)
 * @returns Unified subscription status with source information
 */
export async function getUnifiedSubscriptionStatus(
  user: SafeUser,
  subscriptions?: Subscription[]
): Promise<UnifiedSubscriptionStatus> {
  // Default free status
  const defaultStatus: UnifiedSubscriptionStatus = {
    isPro: false,
    source: "none",
    plan: user.plan || "free",
    expiresAt: null,
    status: "free",
    details: { reason: "No active subscription found" },
  };

  // Track whether the RevenueCat entitlement was *explicitly expired* at decision
  // time. If it was, the legacy `plan` field is stale and MUST NOT re-grant pro
  // (B-3: expiry is enforced on the read side, not only via the EXPIRATION webhook).
  let rcExpired = false;

  try {
    // 1. Check RevenueCat (highest priority - in-app purchases)
    // Debug logging to diagnose subscription status
    logger.info(`[UnifiedSubscription] Checking user ${user.email}:`, {
      isPro: user.isPro,
      isProType: typeof user.isPro,
      subscriptionStatus: user.subscriptionStatus,
      subscriptionPlan: user.subscriptionPlan,
      subscriptionExpiresAt: user.subscriptionExpiresAt,
      plan: user.plan,
    });

    if (user.isPro === true) {
      logger.info(`[UnifiedSubscription] User ${user.email} has active RevenueCat subscription`);

      // B-3: Check expiry at decision time. If the RC entitlement is in the past,
      // it is NOT pro — fall through to other providers, but do NOT use the stale
      // `plan` field as a fallback (handled below via rcExpired).
      if (user.subscriptionExpiresAt && new Date(user.subscriptionExpiresAt) < new Date()) {
        logger.warning(`[UnifiedSubscription] RevenueCat subscription expired for ${user.email}`);
        rcExpired = true;
        // Fall through to check other providers
      } else {
        logger.success(`[UnifiedSubscription] Returning Pro status for ${user.email} from RevenueCat`);
        return {
          isPro: true,
          source: "revenuecat",
          plan: user.subscriptionPlan || user.plan || "pro",
          expiresAt: user.subscriptionExpiresAt ? new Date(user.subscriptionExpiresAt) : null,
          status: user.subscriptionStatus || "active",
          details: {
            provider: "RevenueCat",
            entitlements: user.revenuecatEntitlements || [],
            purchasedAt: user.subscriptionPurchasedAt,
          },
        };
      }
    } else {
      logger.debug(`[UnifiedSubscription] User ${user.email} isPro is not true (value: ${user.isPro})`);
    }

    // 2. Check Polar/Paystack (web-based subscriptions)
    // Self-sufficient: if the caller did not pre-fetch, query Prisma now.
    // (paymentUtils already imports `prisma`; the old circular-dep caveat is gone.)
    let activeSubscriptions = subscriptions;
    if (!activeSubscriptions) {
      try {
        activeSubscriptions = await prisma.subscription.findMany({
          where: { userId: user.id, status: { in: ['active', 'trialing'] } },
        });
      } catch (err) {
        logger.error(
          `[UnifiedSubscription] Failed to fetch subscriptions for ${user.email}:`,
          err instanceof Error ? err.message : String(err),
        );
        activeSubscriptions = [];
      }
    }

    // Find active subscriptions from web providers
    const webSubscriptions = activeSubscriptions.filter(
      (sub) =>
        sub.userId === user.id &&
        sub.email === user.email &&
        (sub.status === "active" || sub.status === "trialing") &&
        (!sub.subscriptionRenewsAt || new Date(sub.subscriptionRenewsAt) > new Date())
    );

    if (webSubscriptions.length > 0) {
      // Get the most recent active subscription
      const latestSubscription = webSubscriptions.sort(
        (a, b) =>
          new Date(b.subscriptionCreatedAt || 0).getTime() -
          new Date(a.subscriptionCreatedAt || 0).getTime()
      )[0];

      logger.info(`[UnifiedSubscription] User ${user.email} has active web subscription: ${latestSubscription.id}`);

      return {
        isPro: true,
        source: "polar", // or paystack - we can distinguish if needed
        plan: user.plan || "pro",
        expiresAt: latestSubscription.subscriptionRenewsAt
          ? new Date(latestSubscription.subscriptionRenewsAt)
          : null,
        status: latestSubscription.status || '',
        details: {
          provider: "Web (Polar/Paystack)",
          subscriptionId: String(latestSubscription.id),
          product: latestSubscription.product,
          currentPeriodEnd: latestSubscription.subscriptionRenewsAt,
        },
      };
    }

    // 3. Check user.plan field (legacy/fallback)
    // B-3: skip this fallback when the RC entitlement was expired at decision
    // time — the `plan` column is stale in that case and must not re-grant pro.
    if (!rcExpired && user.plan && user.plan !== "free") {
      logger.info(`[UnifiedSubscription] User ${user.email} has plan: ${user.plan}`);

      return {
        isPro: true,
        source: "none", // Legacy plan without specific provider
        plan: user.plan,
        expiresAt: null,
        status: "active",
        details: {
          provider: "Legacy plan field",
          note: "Plan exists but no active subscription record found",
        },
      };
    }

    return defaultStatus;
  } catch (error) {
    logger.error(`[UnifiedSubscription] Error checking subscription for ${user.email}:`, error);
    return defaultStatus;
  }
}

/**
 * Determine if user should have Pro access based on ANY payment provider
 * Simplified version for quick checks
 *
 * @param user - User object from database
 * @param subscriptions - Array of Subscription records (optional)
 * @returns boolean indicating if user has Pro access
 */
export async function isUserPro(
  user: SafeUser,
  subscriptions?: Subscription[]
): Promise<boolean> {
  const status = await getUnifiedSubscriptionStatus(user, subscriptions);
  return status.isPro;
}

/**
 * Get subscription source information for display/debugging
 *
 * @param user - User object from database
 * @param subscriptions - Array of Subscription records (optional)
 * @returns Detailed subscription information
 */
export async function getSubscriptionDetails(
  user: SafeUser,
  subscriptions?: Subscription[]
): Promise<{
  isPro: boolean;
  source: SubscriptionSource;
  currentPlan: string | null;
  expirationDate: Date | null;
  allSources: {
    revenuecat: { active: boolean; plan: string | null; expires: Date | null };
    web: { active: boolean; count: number; latest: string | null };
    legacy: { active: boolean; plan: string | null };
  };
}> {
  const unifiedStatus = await getUnifiedSubscriptionStatus(user, subscriptions);

  // Check RevenueCat status
  const revenuecatActive =
    user.isPro === true &&
    (!user.subscriptionExpiresAt || new Date(user.subscriptionExpiresAt) > new Date());

  // Check web subscriptions
  let webActive = false;
  let webCount = 0;
  let latestWebSubscription: string | null = null;

  if (subscriptions) {
    const activeWeb = subscriptions.filter(
      (sub) =>
        sub.userId === user.id &&
        sub.email === user.email &&
        (sub.status === "active" || sub.status === "trialing") &&
        (!sub.subscriptionRenewsAt || new Date(sub.subscriptionRenewsAt) > new Date())
    );

    webActive = activeWeb.length > 0;
    webCount = activeWeb.length;

    if (activeWeb.length > 0) {
      const latest = activeWeb.sort(
        (a, b) =>
          new Date(b.subscriptionCreatedAt || 0).getTime() -
          new Date(a.subscriptionCreatedAt || 0).getTime()
      )[0];
      latestWebSubscription = String(latest.id);
    }
  }

  // Check legacy plan
  const legacyActive = Boolean(user.plan && user.plan !== "free");

  return {
    isPro: unifiedStatus.isPro,
    source: unifiedStatus.source,
    currentPlan: unifiedStatus.plan,
    expirationDate: unifiedStatus.expiresAt,
    allSources: {
      revenuecat: {
        active: revenuecatActive,
        plan: user.subscriptionPlan || null,
        expires: user.subscriptionExpiresAt ? new Date(user.subscriptionExpiresAt) : null,
      },
      web: {
        active: webActive,
        count: webCount,
        latest: latestWebSubscription,
      },
      legacy: {
        active: legacyActive,
        plan: user.plan || null,
      },
    },
  };
}

export type EntitlementUpdate = {
  isPro: boolean;
  plan: string;
  status?: 'active' | 'canceled' | 'expired' | 'past_due' | 'trialing';
  productId?: string | null;
  expiresAt?: Date | null;
  purchasedAt?: Date | null;
};

/** Single source of truth for writing a user's subscription/entitlement columns.
 *  Mirrors the shape used by the RevenueCat webhook (routes/webhooks/revenuecat.ts:333-346). */
export async function applyUserEntitlement(userId: string, upd: EntitlementUpdate): Promise<void> {
  await prisma.user.update({
    where: { id: userId },
    data: {
      isPro: upd.isPro,
      // prisma User.plan is a dynamic string
      plan: upd.plan as any,
      subscriptionStatus: upd.status ?? (upd.isPro ? 'active' : 'canceled'),
      subscriptionPlan: upd.productId ?? null,
      subscriptionExpiresAt: upd.expiresAt ?? null,
      subscriptionPurchasedAt: upd.purchasedAt ?? null,
    },
  });
}