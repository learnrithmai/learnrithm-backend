import { describe, it, expect, vi } from 'vitest';
vi.mock('@/lib/prisma', () => ({ default: {}, prisma: {} }));
import { getPlanType } from '@/controllers/polar-webhook-controller';

describe('Polar getPlanType', () => {
  it('weekly is weekly (it used to fall through to yearly)', () => {
    expect(getPlanType('Learnrithm Weekly', 'week')).toBe('charged_weekly');
    expect(getPlanType('Learnrithm Weekly', undefined)).toBe('charged_weekly');
  });
  it('monthly and yearly unchanged', () => {
    expect(getPlanType('Pro', 'month')).toBe('charged_monthly');
    expect(getPlanType('Pro', 'year')).toBe('charged_yearly');
    expect(getPlanType('Pro Monthly', undefined)).toBe('charged_monthly');
  });
  it('a subscription in its free trial is a trial plan', () => {
    expect(getPlanType('Pro', 'week', 'trialing')).toBe('trial_weekly');
    expect(getPlanType('Pro', 'month', 'trialing')).toBe('trial_monthly');
    expect(getPlanType('Pro', 'year', 'active')).toBe('charged_yearly');
  });
});
