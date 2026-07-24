// tests/middleware/aiRateLimiter.spec.ts
//
// B-2: the AI rate limiter's premium decision is routed through the unified
// entitlement check (isUserPro), so it agrees with usageUtils + getUnifiedSubscriptionStatus.

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { isUserProSpy } = vi.hoisted(() => ({
  isUserProSpy: vi.fn(),
}));

vi.mock('../../src/utils/paymentUtils', () => ({
  isUserPro: isUserProSpy,
}));
vi.mock('../../src/utils/chalkLogger', () => ({
  default: {
    info: vi.fn(), success: vi.fn(), warning: vi.fn(), error: vi.fn(),
    debug: vi.fn(), warn: vi.fn(),
  },
}));

import { isPremiumUser } from '../../src/middleware/rateLimiter/aiRateLimiter';

describe('B-2: aiRateLimiter delegates to the unified entitlement check', () => {
  beforeEach(() => vi.clearAllMocks());

  it('is premium when isUserPro says so', async () => {
    isUserProSpy.mockResolvedValue(true);
    expect(await isPremiumUser({ id: 'u-pro' })).toBe(true);
    expect(isUserProSpy).toHaveBeenCalledTimes(1);
  });

  it('is not premium when isUserPro returns false', async () => {
    isUserProSpy.mockResolvedValue(false);
    expect(await isPremiumUser({ id: 'u-free' })).toBe(false);
  });

  it('fails CLOSED (free tier) if the entitlement lookup throws', async () => {
    isUserProSpy.mockRejectedValue(new Error('lookup failed'));
    // a paid user being temporarily throttled is far less bad than a free user
    // bypassing limits during an outage.
    expect(await isPremiumUser({ id: 'u-x' })).toBe(false);
  });

  it('returns false for a user without an id', async () => {
    expect(await isPremiumUser(undefined)).toBe(false);
    expect(await isPremiumUser({})).toBe(false);
    expect(isUserProSpy).not.toHaveBeenCalled();
  });
});
