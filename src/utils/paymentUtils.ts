import { XP_PRO_PASS_PLAN } from "@/config/xpEconomy";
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

// ─── Subscription status / plan normalization ─────────────────────────────────
// The `Subscription.status` column mixes provider spellings: Paystack webhooks
// historically wrote double-L "cancelled" while Polar's enum is single-L
// "canceled". Canonicalize to Polar's spelling before any comparison so a
// cancelled sub is never mistaken for an active one (and vice versa).
export function normalizeSubscriptionStatus(status: string | null | undefined): string {
  if (!status) return '';
  const s = status.trim().toLowerCase();
  return s === 'cancelled' ? 'canceled' : s;
}

/** Canonical plan value for comparisons: trimmed + lowercased, 'free' when absent. */
export function normalizePlanValue(plan: string | null | undefined): string {
  if (!plan) return 'free';
  return plan.trim().toLowerCase();
}

/** Subscription.status values that grant Pro access (post-normalization). */
const ACTIVE_WEB_SUBSCRIPTION_STATUSES = new Set(['active', 'trialing']);

/** Parse a date-ish value defensively; null when absent or unparseable (NaN guard). */
function toDate(value: string | Date | null | undefined): Date | null {
  if (value === null || value === undefined || value === '') return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Does this Subscription row grant Pro for the user?
 *
 * Join: userId OR email match — Paystack subscription.create rows historically
 * wrote `userId: customer.email`, so an id-only join makes paid subs invisible.
 *
 * Gating: requires an active status AND a *verifiable future* renewal date.
 * A missing/unparseable subscriptionRenewsAt can NOT verify entitlement and
 * must NOT read as active-forever (BUG B).
 */
function isGrantingWebSubscription(sub: Subscription, user: SafeUser): boolean {
  const joined = sub.userId === user.id || sub.email === user.email;
  if (!joined) return false;

  if (!ACTIVE_WEB_SUBSCRIPTION_STATUSES.has(normalizeSubscriptionStatus(sub.status))) {
    return false;
  }

  const renewsAt = toDate(sub.subscriptionRenewsAt);
  if (!renewsAt) return false; // missing/garbage renewsAt → cannot verify → not pro
  return renewsAt.getTime() > Date.now();
}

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
  // time — surfaced in the free-status reason for debuggability. (Its old second
  // job, blocking the legacy `plan` re-grant, is gone: that fallback is removed.)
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
      // it is NOT pro — fall through to other providers.
      // DECISION: isPro=true with a NULL (or unparseable→null) expiry stays Pro:
      // RC webhook grants always set subscriptionExpiresAt, so null-expiry +
      // isPro=true is an intentional manual/lifetime/promo grant (e.g.
      // rc_promo_pro_lifetime). The unearned "Pro" users ride only the legacy
      // plan fallback below and have isPro null/false — removing that fallback
      // fixes them without touching legitimate grants.
      const rcExpiresAt = toDate(user.subscriptionExpiresAt);
      if (rcExpiresAt && rcExpiresAt.getTime() < Date.now()) {
        logger.warning(`[UnifiedSubscription] RevenueCat subscription expired for ${user.email}`);
        rcExpired = true;
        // Fall through to check other providers
      } else {
        logger.success(`[UnifiedSubscription] Returning Pro status for ${user.email} from RevenueCat`);
        return {
          isPro: true,
          source: "revenuecat",
          plan: user.subscriptionPlan || user.plan || "pro",
          expiresAt: rcExpiresAt,
          status: user.subscriptionStatus || "active",
          details: {
            provider: user.subscriptionPlan === XP_PRO_PASS_PLAN ? "XP Pro pass" : "RevenueCat",
            ...(user.subscriptionPlan === XP_PRO_PASS_PLAN ? { xpProPass: true } : {}),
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
    // Fetch by userId OR email: legacy Paystack subscription.create rows wrote
    // `userId: customer.email`, so an id-only query never sees them.
    let activeSubscriptions = subscriptions;
    if (!activeSubscriptions) {
      try {
        activeSubscriptions = await prisma.subscription.findMany({
          where: {
            OR: [{ userId: user.id }, { email: user.email }],
            status: { in: ['active', 'trialing'] },
          },
        });
      } catch (err) {
        logger.error(
          `[UnifiedSubscription] Failed to fetch subscriptions for ${user.email}:`,
          err instanceof Error ? err.message : String(err),
        );
        activeSubscriptions = [];
      }
    }

    // Find active subscriptions from web providers (join + status + verifiable
    // future renewal date — see isGrantingWebSubscription).
    const webSubscriptions = activeSubscriptions.filter((sub) =>
      isGrantingWebSubscription(sub, user)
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

    // 3. No legacy `plan`-only fallback.
    // AUDIT: the old `user.plan !== 'free' → Pro` fallback granted Pro with no
    // expiry and no provider; 56 users read as Pro through it with zero payment
    // evidence (no revenuecatUserId, no subscriptionExpiresAt, no Subscription
    // row) — 85% of all "Pro" reads were unearned. Pro now requires either an
    // RC entitlement (branch 1) or an active web Subscription row (branch 2).
    // Everything else — including a stale `plan` column — is FREE.
    logger.debug(
      `[UnifiedSubscription] No verified subscription for ${user.email} (plan=${user.plan}); returning free`,
    );
    return {
      ...defaultStatus,
      details: {
        reason: rcExpired
          ? 'RevenueCat entitlement expired and no active web subscription found'
          : defaultStatus.details.reason,
      },
    };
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
    const activeWeb = subscriptions.filter((sub) => isGrantingWebSubscription(sub, user));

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

/**
 * Is the user's Pro right now a running 24-hour XP pass (bought with coins)?
 * Downgrade writers check this so a stale provider event (an old subscription
 * expiring / being cancelled) cannot end a pass early. A pass is only ever
 * granted to a user with no paid entitlement, so there is nothing paid to
 * revoke while one runs. Never throws.
 */
export async function holdsActiveXpProPass(userId: string, now: Date = new Date()): Promise<boolean> {
  try {
    const u = await prisma.user.findUnique({
      where: { id: userId },
      select: { isPro: true, subscriptionPlan: true, subscriptionExpiresAt: true },
    });
    return Boolean(
      u &&
        u.isPro === true &&
        u.subscriptionPlan === XP_PRO_PASS_PLAN &&
        u.subscriptionExpiresAt &&
        new Date(u.subscriptionExpiresAt).getTime() > now.getTime()
    );
  } catch {
    return false;
  }
}

/** Single source of truth for writing a user's subscription/entitlement columns.
 *  Mirrors the shape used by the RevenueCat webhook (routes/webhooks/revenuecat.ts:333-346). */
export async function applyUserEntitlement(userId: string, upd: EntitlementUpdate): Promise<void> {
  // A downgrade must not end a running XP Pro pass (see holdsActiveXpProPass).
  // Upgrades always write: a real purchase replaces the pass.
  if (upd.isPro === false && (await holdsActiveXpProPass(userId))) {
    logger.info(`[Entitlement] downgrade skipped for ${userId}: an XP Pro pass is running`);
    return;
  }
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