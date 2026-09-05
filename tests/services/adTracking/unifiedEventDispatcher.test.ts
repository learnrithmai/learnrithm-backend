// tests/services/adTracking/unifiedEventDispatcher.test.ts
import { describe, it, expect, vi, beforeEach } from 'vitest';

const tiktokMock = vi.fn();
vi.mock('@/services/adTracking/tiktokEventsService', () => ({
  sendTikTokEvent: (...args: unknown[]) => tiktokMock(...args),
  TIKTOK_EVENTS: {
    COMPLETE_PAYMENT: 'CompletePayment',
    COMPLETE_REGISTRATION: 'CompleteRegistration',
    START_TRIAL: 'StartTrial',
    INITIATE_CHECKOUT: 'InitiateCheckout',
    ADD_TO_CART: 'AddToCart',
    SEARCH: 'Search',
    VIEW_CONTENT: 'ViewContent',
  },
}));

const { dispatchAddToCartEvent } = await import('@/services/adTracking/unifiedEventDispatcher');

describe('dispatchAddToCartEvent (TikTok-only, 24h guard)', () => {
  beforeEach(() => { tiktokMock.mockReset(); });

  it('first impression sends AddToCart, second within 24h is suppressed', async () => {
    await dispatchAddToCartEvent({ userId: 'u1', userEmail: 'a@b.c' });
    expect(tiktokMock).toHaveBeenCalledTimes(1);
    expect(tiktokMock.mock.calls[0][0].eventName).toBe('AddToCart');

    await dispatchAddToCartEvent({ userId: 'u1', userEmail: 'a@b.c' });
    expect(tiktokMock).toHaveBeenCalledTimes(1); // suppressed
  });

  it('different users are not suppressed by each other', async () => {
    await dispatchAddToCartEvent({ userId: 'u2', userEmail: 'x@y.z' });
    await dispatchAddToCartEvent({ userId: 'u3', userEmail: 'p@q.r' });
    expect(tiktokMock).toHaveBeenCalledTimes(2);
  });

  it('deterministic event_id per user per day: paywall_<userId>_<ISO-date>', async () => {
    await dispatchAddToCartEvent({ userId: 'u9', userEmail: 'a@b.c' });
    const id1 = tiktokMock.mock.calls[0][0].eventId;
    expect(id1).toMatch(/^paywall_u9_\d{4}-\d{2}-\d{2}$/);
    // even if the guard were bypassed, same-day id dedups at TikTok
    expect(id1).toBe(`paywall_u9_${new Date().toISOString().slice(0, 10)}`);
  });

  it('value passed through numerically when provided', async () => {
    await dispatchAddToCartEvent({ userId: 'uA', userEmail: 'a@b.c', value: 9.99, currency: 'USD' });
    expect(tiktokMock.mock.calls[0][0].value).toBe(9.99);
  });
});
