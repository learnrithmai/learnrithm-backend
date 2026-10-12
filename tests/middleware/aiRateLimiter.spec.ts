// tests/middleware/aiRateLimiter.spec.ts
//
// B-2: the AI rate limiter's premium decision is routed through the unified
// entitlement check (isUserPro), so it agrees with usageUtils + getUnifiedSubscriptionStatus.
//
// BUG-005/013/018 sprint (2026-10-12): adds coverage for the two-bucket design —
// GET /ai/jobs/:jobId status polls must never consume the AI generation budget,
// and the legitimate generate→poll→quiz flow must fit a free user's budget
// while scripted abuse is still rejected.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request, Response, NextFunction } from 'express';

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

import {
  aiRateLimiter,
  isJobStatusRequest,
  isPremiumUser,
  aiRateLimiterConfig,
} from '../../src/middleware/rateLimiter/aiRateLimiter';

// ---------------------------------------------------------------------------
// Harness: drive the middleware with mocked req/res
// ---------------------------------------------------------------------------

function makeReq(overrides: Partial<Pick<Request, 'method' | 'path' | 'originalUrl'>> = {}): Request {
  return {
    method: 'POST',
    path: '/ai/generate-quiz',
    originalUrl: '/api/v2/ai/generate-quiz',
    user: { id: 'user-bucket-test' },
    ...overrides,
  } as unknown as Request;
}

function makeRes(): Response & { jsonBody: any; statusCode: number; headers: Record<string, unknown> } {
  const headers = {} as Record<string, unknown>;
  const res: any = {
    jsonBody: undefined as any,
    statusCode: 0,
    headers,
    setHeader(name: string, value: unknown) { headers[name.toLowerCase()] = value; },
    status(code: number) { res.statusCode = code; return res; },
    json(body: any) { res.jsonBody = body; return res; },
  };
  return res as any;
}

async function run(
  req: Request,
  middleware: typeof aiRateLimiter = aiRateLimiter,
): Promise<{ nexted: boolean; res: ReturnType<typeof makeRes> }> {
  const res = makeRes();
  let nexted = false;
  await middleware(req, res, (() => { nexted = true; }) as NextFunction);
  return { nexted, res };
}

// ---------------------------------------------------------------------------
// B-2 (pre-existing contract, kept green)
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Status-poll detection
// ---------------------------------------------------------------------------

describe('isJobStatusRequest', () => {
  it('matches GET /ai/jobs/:id (router-relative path)', () => {
    expect(isJobStatusRequest({ method: 'GET', path: '/ai/jobs/job_123', originalUrl: '/api/v2/ai/jobs/job_123' } as any)).toBe(true);
  });

  it('matches via full originalUrl when path is already consumed', () => {
    expect(isJobStatusRequest({ method: 'GET', path: '/jobs/job_123', originalUrl: '/api/v2/ai/jobs/job_123' } as any)).toBe(true);
  });

  it('does NOT match POST /ai/generate-course or non-job GETs', () => {
    expect(isJobStatusRequest({ method: 'POST', path: '/ai/jobs/job_1', originalUrl: '/api/v2/ai/jobs/job_1' } as any)).toBe(false);
    expect(isJobStatusRequest({ method: 'GET', path: '/ai/generate-quiz', originalUrl: '/api/v2/ai/generate-quiz' } as any)).toBe(false);
    expect(isJobStatusRequest({ method: 'GET', path: '/ai/jobs/job_1/result', originalUrl: '/api/v2/ai/jobs/job_1/result' } as any)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// THE BUG, THEN THE FIX — same traffic, old prod limits vs new limits
// ---------------------------------------------------------------------------

describe('BUG-005 regression: one generation + polls + quiz within a free budget', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    isUserProSpy.mockResolvedValue(false); // free user — the tier that broke
  });

  it('NEW limits: 4 generations + 150 status polls + 1 quiz all pass; polls burn ZERO generation points', async () => {
    // The exact mobile flow: generate-course (with client-side retries),
    // 2s polling up to 150 attempts, then the post-course quiz (BUG-018's call).
    for (let i = 0; i < 4; i++) {
      const r = await run(makeReq({ method: 'POST', path: '/ai/generate-course', originalUrl: '/api/v2/ai/generate-course' }));
      expect(r.nexted).toBe(true);
    }
    for (let i = 0; i < 150; i++) {
      const r = await run(makeReq({ method: 'GET', path: '/ai/jobs/job_x', originalUrl: '/api/v2/ai/jobs/job_x' }));
      expect(r.nexted).toBe(true);
    }
    const quiz = await run(makeReq({ method: 'POST', path: '/ai/generate-quiz', originalUrl: '/api/v2/ai/generate-quiz' }));
    expect(quiz.nexted).toBe(true);

    // Generation bucket only saw the 5 real calls; 150 polls left it untouched.
    const remaining = Number(quiz.res.headers['x-ratelimit-remaining']);
    expect(remaining).toBe(aiRateLimiterConfig.freePoints - 5);
    expect(remaining).toBeGreaterThan(0);
  });

  it('OLD prod limits (20/hour, reproduced via env in a fresh module) reject the same legitimate traffic', async () => {
    // Reproduce the historical prod budget: NODE_ENV=production with the
    // pre-fix numbers (free 20/hour) pinned via env overrides. Under the old
    // design EVERY /ai request — generations AND job-status polls — consumed
    // that one 20-point bucket, and the measured real flow (1 generation +
    // ~45 polls + quiz, see e2e baseline) needed ~46 points. So the 21st /ai
    // call in an hour 429'd with "You have exceeded your AI usage limit" —
    // mid-polling, before the quiz (BUG-005/013/018).
    vi.resetModules();
    const prevEnv = process.env.NODE_ENV;
    const prevFree = process.env.AI_RATE_LIMIT_FREE_PER_HOUR;
    const prevPremium = process.env.AI_RATE_LIMIT_PREMIUM_PER_HOUR;
    process.env.NODE_ENV = 'production';
    process.env.AI_RATE_LIMIT_FREE_PER_HOUR = '20';
    process.env.AI_RATE_LIMIT_PREMIUM_PER_HOUR = '100';
    try {
      const mod = await import('../../src/middleware/rateLimiter/aiRateLimiter');
      expect(mod.aiRateLimiterConfig.freePoints).toBe(20);
      expect(mod.aiRateLimiterConfig.premiumPoints).toBe(100);

      let rejected = 0;
      let firstReject: any = null;
      for (let i = 0; i < 25; i++) {
        const r = await run(
          makeReq({ method: 'POST', path: '/ai/generate-course', originalUrl: '/api/v2/ai/generate-course' }),
          mod.aiRateLimiter,
        );
        if (!r.nexted) { rejected++; if (!firstReject) firstReject = r.res; }
      }
      // Old budget: 20 points total → the 21st request is the first rejection.
      expect(rejected).toBe(5);
      expect(firstReject.statusCode).toBe(429);
      expect(firstReject.jsonBody.message).toMatch(/AI usage limit/);
    } finally {
      process.env.NODE_ENV = prevEnv;
      if (prevFree === undefined) delete process.env.AI_RATE_LIMIT_FREE_PER_HOUR; else process.env.AI_RATE_LIMIT_FREE_PER_HOUR = prevFree;
      if (prevPremium === undefined) delete process.env.AI_RATE_LIMIT_PREMIUM_PER_HOUR; else process.env.AI_RATE_LIMIT_PREMIUM_PER_HOUR = prevPremium;
      vi.resetModules();
    }
  });
});

// ---------------------------------------------------------------------------
// Abuse protection under the new limits
// ---------------------------------------------------------------------------

describe('abuse is still rejected under the new limits', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    isUserProSpy.mockResolvedValue(false);
  });

  it('free user exceeding the generation budget gets 429 with a Retry-After', async () => {
    let rejected: ReturnType<typeof makeRes> | null = null;
    for (let i = 0; i <= aiRateLimiterConfig.freePoints; i++) {
      const r = await run(makeReq({ method: 'POST', path: '/ai/generate-course', originalUrl: '/api/v2/ai/generate-course' }));
      if (!r.nexted) { rejected = r.res; break; }
    }
    expect(rejected).not.toBeNull();
    expect(rejected!.statusCode).toBe(429);
    expect(rejected!.jsonBody.error).toBe('AI rate limit exceeded');
    expect(Number(rejected!.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('a hammering poller (beyond 2/sec sustained) is rate-capped by the status bucket', async () => {
    let rejected: ReturnType<typeof makeRes> | null = null;
    for (let i = 0; i <= aiRateLimiterConfig.statusPoints; i++) {
      const r = await run(makeReq({ method: 'GET', path: '/ai/jobs/job_x', originalUrl: '/api/v2/ai/jobs/job_x' }));
      if (!r.nexted) { rejected = r.res; break; }
    }
    expect(rejected).not.toBeNull();
    expect(rejected!.statusCode).toBe(429);
    expect(rejected!.jsonBody.error).toBe('Too many status checks');
  });

  it('premium users draw from a separate, larger bucket', async () => {
    isUserProSpy.mockResolvedValue(true);
    const r = await run(makeReq({ method: 'POST', path: '/ai/chat', originalUrl: '/api/v2/ai/chat' }));
    expect(r.nexted).toBe(true);
    expect(Number(r.res.headers['x-ratelimit-limit'])).toBe(aiRateLimiterConfig.premiumPoints);
  });
});

// ---------------------------------------------------------------------------
// Config sanity
// ---------------------------------------------------------------------------

describe('limiter configuration', () => {
  it('generation budgets leave real headroom over the legacy 20/hour cap', () => {
    expect(aiRateLimiterConfig.freePoints).toBeGreaterThanOrEqual(120);
    expect(aiRateLimiterConfig.premiumPoints).toBeGreaterThanOrEqual(600);
  });

  it('status bucket admits the client polling rate with margin (150 polls/5min + 4x)', () => {
    expect(aiRateLimiterConfig.statusPoints).toBeGreaterThanOrEqual(600);
    expect(aiRateLimiterConfig.statusDurationSec).toBe(300);
  });
});
