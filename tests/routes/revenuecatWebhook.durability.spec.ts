// tests/routes/revenuecatWebhook.durability.spec.ts
//
// B-4: the RevenueCat webhook must be durable.
//   - enqueue the event to WebhookEvent BEFORE responding 200
//   - if enqueue fails, return 500 (so RC retries) + capture to Sentry
//   - if already processed, return 200 and SKIP side effects
//   - if processing throws, mark not-processed + capture to Sentry (never silent)

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { prismaMock, sentrySpy, notifyWelcomeProSpy, dispatchSpy, appsflyerSpy, expoSpies } = vi.hoisted(() => ({
  prismaMock: {
    webhookEvent: { upsert: vi.fn(), update: vi.fn(), findUnique: vi.fn() },
    user: { findFirst: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
    paywallEvent: { create: vi.fn() },
  },
  sentrySpy: { captureException: vi.fn() },
  notifyWelcomeProSpy: vi.fn().mockResolvedValue(undefined),
  dispatchSpy: vi.fn().mockResolvedValue(undefined),
  appsflyerSpy: vi.fn().mockResolvedValue(undefined),
  expoSpies: {
    sendExpoProUpgradeNotification: vi.fn().mockResolvedValue(undefined),
    sendExpoSubscriptionCancellationNotification: vi.fn().mockResolvedValue(undefined),
    sendExpoSubscriptionExpirationNotification: vi.fn().mockResolvedValue(undefined),
    sendExpoBillingIssueNotification: vi.fn().mockResolvedValue(undefined),
    sendExpoNotificationToUsers: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock('../../src/config/db/prisma', () => ({ prisma: prismaMock, default: prismaMock }));
vi.mock('@sentry/node', () => ({ captureException: sentrySpy.captureException }));
vi.mock('../../src/services/oneSignalService', () => ({ notifyWelcomePro: notifyWelcomeProSpy }));
vi.mock('../../src/services/adTracking', () => ({ dispatchPurchaseEvent: dispatchSpy }));
vi.mock('../../src/services/adTracking/appsflyerService', () => ({ sendAppsFlyerSubscription: appsflyerSpy }));
vi.mock('../../src/services/expoNotificationService', () => expoSpies);
vi.mock('../../src/utils/chalkLogger', () => ({
  default: {
    info: vi.fn(), success: vi.fn(), warning: vi.fn(), error: vi.fn(),
    debug: vi.fn(), warn: vi.fn(),
  },
}));

import router from '../../src/routes/webhooks/revenuecat';

/** Pull the main POST handler out of the Express Router (skips the verify middleware,
 *  which is exercised by its own auth concerns, not durability). */
function getRcPostHandler(): (req: any, res: any) => Promise<void> {
  // router.stack[0].route.stack = [verifyRevenueCatWebhook, mainHandler]
  const layer = (router as any).stack[0].route.stack;
  return layer[layer.length - 1].handle;
}

const handler = getRcPostHandler();

const buildReqRes = (event: any) => {
  const req = { body: { api_version: '1.0', event } } as any;
  const res = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  } as any;
  return { req, res };
};

// Fixed timestamp so the 60s dedupe bucket in buildRevenueCatEventId is
// deterministic: floor(1700000000000 / 60_000) = 28333333.
const testEvent = {
  type: 'TEST',
  app_user_id: 'u1',
  environment: 'PRODUCTION',
  event_timestamp_ms: 1700000000000,
};

describe('B-4: durable RevenueCat webhook', () => {
  beforeEach(() => vi.clearAllMocks());

  it('enqueues the event before returning 200; an unresolvable user is left unprocessed for replay', async () => {
    prismaMock.webhookEvent.upsert.mockResolvedValue({ eventId: 'id', processed: false });
    prismaMock.user.findFirst.mockResolvedValue(null); // no user → handler returns cleanly
    const { req, res } = buildReqRes(testEvent);

    await handler(req, res);

    // enqueue happened
    expect(prismaMock.webhookEvent.upsert).toHaveBeenCalledTimes(1);
    const eventId = prismaMock.webhookEvent.upsert.mock.calls[0][0].where.eventId;
    // dd test-fix: event ids are now 60s-bucketed from the event timestamp
    // (buildRevenueCatEventId — retries inside the window dedupe), not a
    // monotonic counter. Assert the exact bucket deterministically.
    expect(eventId).toBe('rc_TEST_u1_notx_28333333');

    // 200 returned
    expect(res.status).toHaveBeenCalledWith(200);
    // dd test-fix: unresolvable users no longer mark the event processed —
    // handler outcome 'user_unresolved' deliberately leaves processed=false so
    // a later replay (TRANSFER linking / matching login) can pick it up
    // (see the handler's user_unresolved branch).
    expect(prismaMock.webhookEvent.update).not.toHaveBeenCalled();
  });

  it('returns 500 and captures to Sentry when enqueue fails (so RC retries)', async () => {
    prismaMock.webhookEvent.upsert.mockRejectedValue(new Error('db down'));
    const { req, res } = buildReqRes(testEvent);

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(500);
    // no processing attempted
    expect(prismaMock.user.findFirst).not.toHaveBeenCalled();
    expect(sentrySpy.captureException).toHaveBeenCalledTimes(1);
  });

  it('skips side effects when the event was already processed', async () => {
    prismaMock.webhookEvent.upsert.mockResolvedValue({ eventId: 'id', processed: true });
    const { req, res } = buildReqRes(testEvent);

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    // alreadyProcessed → handleRevenueCatEvent never runs (no user lookup)
    expect(prismaMock.user.findFirst).not.toHaveBeenCalled();
    // and it is NOT re-marked
    expect(prismaMock.webhookEvent.update).not.toHaveBeenCalled();
  });

  it('marks the event not-processed + captures to Sentry on processing failure', async () => {
    prismaMock.webhookEvent.upsert.mockResolvedValue({ eventId: 'id', processed: false });
    // processing blows up inside handleRevenueCatEvent
    prismaMock.user.findFirst.mockRejectedValue(new Error('boom'));
    const { req, res } = buildReqRes(testEvent);

    await handler(req, res);

    // 200 was still sent (RC not penalized for our internal failure)
    expect(res.status).toHaveBeenCalledWith(200);
    const updateArg = prismaMock.webhookEvent.update.mock.calls[0][0];
    expect(updateArg.data.processed).toBe(false);
    expect(updateArg.data.errorCount).toEqual({ increment: 1 });
    expect(updateArg.data.lastError).toContain('boom');
    expect(sentrySpy.captureException).toHaveBeenCalledTimes(1);
  });
});
