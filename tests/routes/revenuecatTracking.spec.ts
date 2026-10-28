/**
 * RevenueCat webhook → ad-tracking dispatch tests
 *
 * Covers the TikTok tracking wiring added 2026-09-04:
 *  - Trial INITIAL_PURCHASE → StartTrial (TikTok-only), NOT CompletePayment
 *  - Paid INITIAL_PURCHASE / TRIAL_CONVERSION / RENEWAL → dispatchPurchaseEvent
 *  - PAYWALL_IMPRESSION → dispatchAddToCartEvent with value/currency/productId
 *    spread only when product_id is present
 *
 * Reuses the handler-extraction + webhookEvent-enqueue mocking pattern from
 * revenuecatWebhook.durability.spec.ts (the durable enqueue wrapper runs before
 * the event switch, so it must be mocked to return not-already-processed).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const {
  prismaMock, dispatchPurchaseSpy, dispatchStartTrialSpy, dispatchAddToCartSpy,
} = vi.hoisted(() => ({
  prismaMock: {
    webhookEvent: { upsert: vi.fn(), update: vi.fn(), findUnique: vi.fn() },
    user: { findFirst: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
    paywallEvent: { create: vi.fn() },
  },
  dispatchPurchaseSpy: vi.fn().mockResolvedValue(undefined),
  dispatchStartTrialSpy: vi.fn().mockResolvedValue(undefined),
  dispatchAddToCartSpy: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/config/db/prisma', () => ({ prisma: prismaMock, default: prismaMock }));
vi.mock('@sentry/node', () => ({ captureException: vi.fn() }));
vi.mock('@/services/adTracking', () => ({
  dispatchPurchaseEvent: dispatchPurchaseSpy,
  dispatchStartTrialEvent: dispatchStartTrialSpy,
  dispatchAddToCartEvent: dispatchAddToCartSpy,
}));
vi.mock('@/services/adTracking/appsflyerService', () => ({ sendAppsFlyerSubscription: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/services/expoNotificationService', () => ({
  sendExpoNotificationToUsers: vi.fn().mockResolvedValue(undefined),
  sendExpoProUpgradeNotification: vi.fn().mockResolvedValue(undefined),
  sendExpoSubscriptionCancellationNotification: vi.fn().mockResolvedValue(undefined),
  sendExpoSubscriptionExpirationNotification: vi.fn().mockResolvedValue(undefined),
  sendExpoBillingIssueNotification: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/utils/chalkLogger', () => ({
  default: {
    info: vi.fn(), success: vi.fn(), warning: vi.fn(), error: vi.fn(),
    debug: vi.fn(), warn: vi.fn(),
  },
}));

import router from '@/routes/webhooks/revenuecat';

/** Pull the main POST handler out of the Express Router (skips verify middleware). */
function getRcPostHandler(): (req: any, res: any) => Promise<void> {
  const layer = (router as any).stack[0].route.stack;
  return layer[layer.length - 1].handle;
}

const handler = getRcPostHandler();

const USER_ID = 'u_test_user';

const buildReqRes = (event: any) => {
  const req = { body: { api_version: '1.0', event } } as any;
  const res = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  } as any;
  return { req, res };
};

describe('RevenueCat webhook ad-tracking dispatch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Durable enqueue: fresh event, not already processed
    prismaMock.webhookEvent.upsert.mockResolvedValue({ eventId: 'id', processed: false });
    // User resolution for the event switch
    prismaMock.user.findFirst.mockResolvedValue({
      id: USER_ID, email: 'test@example.com', phoneNumber: null, isPro: false,
    });
    prismaMock.user.update.mockResolvedValue({});
    prismaMock.paywallEvent.create.mockResolvedValue({});
  });

  it('trial INITIAL_PURCHASE sends StartTrial and NOT CompletePayment', async () => {
    const { req, res } = buildReqRes({
      type: 'INITIAL_PURCHASE',
      app_user_id: USER_ID,
      product_id: 'learnrithm_pro_trial_1w',
      // dd test-fix: trials are now detected from RC's period_type === 'trial'
      // (decideRevenueCatAdTracking) — no live product id contains "trial",
      // so the old product-id-sniffing payload no longer trips trial mode.
      period_type: 'trial',
      price_in_purchased_currency: 0,
      currency: 'USD',
      transaction_id: 'tx_trial_1',
      entitlement_ids: ['pro'],
    });

    await handler(req, res);

    expect(dispatchStartTrialSpy).toHaveBeenCalledTimes(1);
    expect(dispatchPurchaseSpy).not.toHaveBeenCalled();
  });

  it('paid INITIAL_PURCHASE sends CompletePayment and NOT StartTrial', async () => {
    const { req, res } = buildReqRes({
      type: 'INITIAL_PURCHASE',
      app_user_id: USER_ID,
      product_id: 'learnrithm_pro_monthly_9.99',
      price_in_purchased_currency: 9.99,
      currency: 'USD',
      transaction_id: 'tx_paid_1',
      entitlement_ids: ['pro'],
    });

    await handler(req, res);

    expect(dispatchPurchaseSpy).toHaveBeenCalledTimes(1);
    expect(dispatchStartTrialSpy).not.toHaveBeenCalled();
  });

  it('TRIAL_CONVERSION sends CompletePayment (conversion, not another StartTrial)', async () => {
    const { req, res } = buildReqRes({
      type: 'TRIAL_CONVERSION',
      app_user_id: USER_ID,
      product_id: 'learnrithm_pro_trial_1w',
      price_in_purchased_currency: 9.99,
      currency: 'USD',
      transaction_id: 'tx_conv_1',
      entitlement_ids: ['pro'],
    });

    await handler(req, res);

    expect(dispatchPurchaseSpy).toHaveBeenCalledTimes(1);
    expect(dispatchStartTrialSpy).not.toHaveBeenCalled();
  });

  it('RENEWAL sends CompletePayment regardless of trial-named product', async () => {
    const { req, res } = buildReqRes({
      type: 'RENEWAL',
      app_user_id: USER_ID,
      product_id: 'learnrithm_pro_trial_1w',
      price_in_purchased_currency: 9.99,
      currency: 'USD',
      transaction_id: 'tx_ren_1',
      entitlement_ids: ['pro'],
    });

    await handler(req, res);

    expect(dispatchPurchaseSpy).toHaveBeenCalledTimes(1);
    expect(dispatchStartTrialSpy).not.toHaveBeenCalled();
  });

  it('PAYWALL_IMPRESSION sends AddToCart with value/currency/productId when product_id present', async () => {
    const { req, res } = buildReqRes({
      type: 'PAYWALL_IMPRESSION',
      app_user_id: USER_ID,
      product_id: 'learnrithm_pro_monthly_9.99',
    });

    await handler(req, res);

    expect(dispatchAddToCartSpy).toHaveBeenCalledTimes(1);
    const arg = dispatchAddToCartSpy.mock.calls[0][0];
    expect(arg.userId).toBe(USER_ID);
    expect(arg.value).toBe(9.99); // extractPriceFromProductId('monthly') → 9.99
    expect(arg.currency).toBe('USD');
    expect(arg.productId).toBe('learnrithm_pro_monthly_9.99');
  });

  it('PAYWALL_IMPRESSION omits value/currency/productId when product_id absent', async () => {
    const { req, res } = buildReqRes({
      type: 'PAYWALL_IMPRESSION',
      app_user_id: USER_ID,
    });

    await handler(req, res);

    expect(dispatchAddToCartSpy).toHaveBeenCalledTimes(1);
    const arg = dispatchAddToCartSpy.mock.calls[0][0];
    expect(arg.value).toBeUndefined();
    expect(arg.currency).toBeUndefined();
    expect(arg.productId).toBeUndefined();
  });
});
