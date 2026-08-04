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
import { getUnifiedSubscriptionStatus, getSubscriptionDetails } from '@/utils/paymentUtils';

const router = Router();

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

export default router;