/**
 * Subscription Verification Endpoint
 *
 * Provides a unified endpoint that checks subscription status across ALL payment providers:
 * - RevenueCat (in-app purchases)
 * - Polar (web-based)
 * - Paystack (web-based)
 *
 * This ensures users who subscribed via web are recognized in the app and vice versa.
 */

import { Router } from 'express';
import { Request, Response } from 'express';
import prisma from '@/config/db/prisma';
import frontendSessionAuth from '@/middleware/auth/frontendSessionAuth';
import { asyncWrapper } from '@/middleware/asyncWrapper';
import { communityRedeemRateLimiter } from '@/middleware/rateLimiter/communityRedeemRateLimiter';
import { getUnifiedSubscriptionStatus, getSubscriptionDetails } from '@/utils/paymentUtils';
import { sendPlanStartedEmail } from '@/services/email/planStartedEmail';
import { Prisma } from '@prisma/client';

const router = Router();

/**
 * Add whole months to a date, clamping the day-of-month (Jan 31 + 1 month is
 * Feb 28, not Mar 3). Used to compute community-grant expiries.
 */
function addMonths(date: Date, months: number): Date {
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth() + months;
  const day = date.getUTCDate();
  // Day 0 of the NEXT month = last day of the target month.
  const daysInTargetMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month, Math.min(day, daysInTargetMonth),
    date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds(), date.getUTCMilliseconds()));
}

/**
 * POST /api/subscriptions/verify
 *
 * Unified subscription verification endpoint that checks ALL payment providers
 * Called by the frontend to get the latest subscription status from the database
 *
 * Auth-protected (requires valid JWT)
 */
router.post('/verify', frontendSessionAuth, asyncWrapper(async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string };

  try {
    // Fetch user and their subscriptions in parallel
    const [dbUser, userSubscriptions] = await Promise.all([
      prisma.user.findUnique({
        where: { id: user.id },
        select: {
          id: true,
          email: true,
          isPro: true,
          subscriptionStatus: true,
          subscriptionPlan: true,
          subscriptionExpiresAt: true,
          subscriptionPurchasedAt: true,
          revenuecatEntitlements: true,
          plan: true,
          // Ad-gate marker — the web hides ads for paying Pro but shows them
          // for community-redeemed users. MUST be selected or the marker is
          // always undefined (live-caught 2026-11-08: response returned null).
          partnerCommunity: true,
          partnerCommunitySlug: true,
        },
      }),
      prisma.subscription.findMany({
        where: {
          userId: user.id,
          email: user.email,
        },
        orderBy: {
          subscriptionCreatedAt: 'desc',
        },
      }),
    ]);

    if (!dbUser) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Get unified subscription status across all providers
    const unifiedStatus = await getUnifiedSubscriptionStatus(dbUser as any, userSubscriptions);

    // Get detailed subscription information for debugging
    const subscriptionDetails = await getSubscriptionDetails(dbUser as any, userSubscriptions);

    res.json({
      isPro: unifiedStatus.isPro,
      subscriptionStatus: unifiedStatus.status,
      subscriptionPlan: unifiedStatus.plan,
      subscriptionExpiresAt: unifiedStatus.expiresAt?.toISOString() || null,
      entitlements: dbUser.revenuecatEntitlements || [],
      plan: dbUser.plan || 'free',
      // Community-partner grant marker — set by community-code redemption.
      // The web ad gate reads this: redeemed Pro users KEEP seeing ads
      // (owner decision 2026-11-08); only PAYING subscribers go ad-free.
      partnerCommunity: dbUser.partnerCommunity || null,
      partnerCommunitySlug: dbUser.partnerCommunitySlug || null,
      // Additional unified information
      subscriptionSource: unifiedStatus.source,
      subscriptionDetails: unifiedStatus.details,
      // Detailed breakdown by provider (for debugging)
      allSources: subscriptionDetails.allSources,
    });
  } catch (error) {
    console.error('[Verify Subscription] Error:', error);
    res.status(500).json({ error: 'Failed to verify subscription' });
  }
}));

/**
 * GET /api/subscriptions/details
 *
 * Get detailed subscription information across all providers
 * Useful for debugging and admin panels
 *
 * Auth-protected (requires valid JWT)
 */
router.get('/details', frontendSessionAuth, asyncWrapper(async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string };

  try {
    const [dbUser, userSubscriptions] = await Promise.all([
      prisma.user.findUnique({
        where: { id: user.id },
      }),
      prisma.subscription.findMany({
        where: {
          userId: user.id,
          email: user.email,
        },
        orderBy: {
          subscriptionCreatedAt: 'desc',
        },
      }),
    ]);

    if (!dbUser) {
      return res.status(404).json({ error: 'User not found' });
    }

    const subscriptionDetails = await getSubscriptionDetails(dbUser as any, userSubscriptions);

    res.json({
      success: true,
      data: subscriptionDetails,
    });
  } catch (error) {
    console.error('[Get Subscription Details] Error:', error);
    res.status(500).json({ error: 'Failed to get subscription details' });
  }
}));

/**
 * POST /api/v2/subscriptions/redeem-community-code
 *
 * Redeem a community partner code: grants Pro for the code's durationMonths
 * on top of any existing expiry (never shortens one). One redemption per
 * user, lifetime — the CommunityRedemption insert IS the guard (unique userId
 * → P2002 → 409 ALREADY_REDEEMED).
 *
 * Auth-protected (frontendSessionAuth) + communityRedeemRateLimiter
 * (attempts/hour per user).
 *
 * Contract (exact — clients and the admin surface depend on it):
 *   400 { error: "Code is required" }
 *   404 { error: "Invalid code", code: "INVALID_CODE" }
 *   403 { error: "This code is no longer active", code: "CODE_INACTIVE" }
 *   403 { error: "This code has expired", code: "CODE_EXPIRED" }
 *   403 { error: "This code has reached its limit", code: "CODE_CAP_REACHED" }
 *   409 { error: "You have already redeemed a community code",
 *         code: "ALREADY_REDEEMED", community, redeemedAt }
 *   200 { success: true, community: { name, slug }, plan: 'charged_yearly',
 *         expiresAt, extended, planEndsAt }
 */
router.post(
  '/redeem-community-code',
  frontendSessionAuth,
  communityRedeemRateLimiter,
  asyncWrapper(async (req: Request, res: Response) => {
    const authUser = req.user as { id: string; email: string };

    const rawCode = typeof req.body?.code === 'string' ? req.body.code.trim().toUpperCase() : '';
    if (!rawCode) {
      return res.status(400).json({ error: 'Code is required' });
    }

    // Fresh DB read: req.user can be up to 30s stale (auth middleware cache)
    // and the grant below needs the live subscription fields.
    const user = await prisma.user.findUnique({
      where: { id: authUser.id },
      select: {
        id: true,
        email: true,
        name: true,
        isPro: true,
        subscriptionExpiresAt: true,
        subscriptionPurchasedAt: true,
        revenuecatEntitlements: true,
      },
    });
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    const communityCode = await prisma.communityCode.findUnique({ where: { code: rawCode } });
    if (!communityCode) {
      return res.status(404).json({ error: 'Invalid code', code: 'INVALID_CODE' });
    }
    if (!communityCode.active) {
      return res
        .status(403)
        .json({ error: 'This code is no longer active', code: 'CODE_INACTIVE' });
    }
    if (communityCode.validUntil && communityCode.validUntil.getTime() < Date.now()) {
      return res.status(403).json({ error: 'This code has expired', code: 'CODE_EXPIRED' });
    }
    if (communityCode.maxRedemptions !== null && communityCode.maxRedemptions !== undefined) {
      const redeemedCount = await prisma.communityRedemption.count({
        where: { code: communityCode.code },
      });
      if (redeemedCount >= communityCode.maxRedemptions) {
        return res
          .status(403)
          .json({ error: 'This code has reached its limit', code: 'CODE_CAP_REACHED' });
      }
    }

    const now = new Date();
    const proposedExpiry = addMonths(now, communityCode.durationMonths);

    // TRUE only when the user is already Pro AND their paid expiry is already
    // further out than this code would grant — the grant then keeps their
    // later date (extended=true signals "nothing shortened/changed").
    const alreadyProWithLaterExpiry =
      user.isPro === true &&
      !!user.subscriptionExpiresAt &&
      user.subscriptionExpiresAt.getTime() > proposedExpiry.getTime();
    const newExpiry = alreadyProWithLaterExpiry
      ? (user.subscriptionExpiresAt as Date)
      : proposedExpiry;

    // The log-row insert is the double-redeem guard: unique userId index,
    // P2002 → the user already redeemed SOME community code before.
    try {
      await prisma.communityRedemption.create({
        data: {
          userId: user.id,
          email: user.email,
          code: communityCode.code,
          communitySlug: communityCode.communitySlug,
          communityName: communityCode.communityName,
          redeemedAt: now,
          ip: req.headers['cf-connecting-ip']
            ? String(req.headers['cf-connecting-ip'])
            : (req.ip ?? null),
          userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null,
        },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const existing = await prisma.communityRedemption.findUnique({ where: { userId: user.id } });
        return res.status(409).json({
          error: 'You have already redeemed a community code',
          code: 'ALREADY_REDEEMED',
          community: existing?.communityName ?? null,
          redeemedAt: existing?.redeemedAt?.toISOString() ?? null,
        });
      }
      throw err;
    }

    // Grant Pro. purchasedAt is stamped only when the user was NOT already
    // Pro — an existing purchase timestamp is never moved.
    const entitlements = Array.from(new Set([...(user.revenuecatEntitlements ?? []), 'pro']));
    await prisma.user.update({
      where: { id: user.id },
      data: {
        isPro: true,
        subscriptionStatus: 'active',
        subscriptionPlan: 'charged_yearly',
        // plan MUST be set too: the web video gate reads User.plan via
        // get-country-plan ('free' → paywall), and plan surfaces show it
        // verbatim. Live-caught 2026-11-07: a redeemed user had
        // subscriptionPlan=charged_yearly but plan='free' → paywall shown.
        plan: 'charged_yearly',
        subscriptionExpiresAt: newExpiry,
        ...(user.isPro !== true ? { subscriptionPurchasedAt: now } : {}),
        revenuecatEntitlements: entitlements,
        partnerCommunity: communityCode.communityName,
        partnerCommunitySlug: communityCode.communitySlug,
        partnerRedeemedAt: now,
      },
    });

    // Plan-start email, NON-BLOCKING: a mail failure must never fail the grant.
    sendPlanStartedEmail({
      userId: user.id,
      email: user.email,
      name: user.name,
      planLabel: 'yearly',
      planEndsAt: newExpiry,
      source: 'community',
      communityName: communityCode.communityName,
    }).catch(() => {});

    return res.status(200).json({
      success: true,
      community: { name: communityCode.communityName, slug: communityCode.communitySlug },
      plan: 'charged_yearly',
      expiresAt: newExpiry.toISOString(),
      extended: alreadyProWithLaterExpiry,
      planEndsAt: newExpiry.toISOString(),
    });
  }),
);

export default router;