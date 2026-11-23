/**
 * POST /ads/intent is PUBLIC on purpose: the mobile app shows the Hola banner
 * on onboarding and signup, before the user has an account. While it sat
 * behind frontendSessionAuth every one of those calls was rejected with 401.
 *
 * The endpoint is bounded by its own per-IP bucket, and going over the limit
 * answers the normal "no message" shape so the client never sees an error.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import express from 'express';

import { adsIntentRateLimiter } from '../../middleware/rateLimiter/adsIntentRateLimiter';
import adsRouter from '../api/v2/ads';

const { chatCompletion } = vi.hoisted(() => {
  // Read once when the limiter module loads, so it must be set before imports.
  process.env.ADS_INTENT_RATE_LIMIT_PER_HOUR = '3';
  return { chatCompletion: vi.fn() };
});
vi.mock('@/services/openai/openaiService', () => ({
  default: { chatCompletion: (...args: unknown[]) => chatCompletion(...args) },
}));

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/ads', adsIntentRateLimiter, adsRouter);
  return app;
}

const body = {
  messages: [{ role: 'user', content: 'Learnrithm study app' }],
  context: 'user is picking their grade level during onboarding',
};

describe('POST /ads/intent without a session', () => {
  beforeEach(() => {
    chatCompletion.mockReset();
    chatCompletion.mockResolvedValue({
      content: JSON.stringify({ message: 'Any good backpacks you would recommend?', commercial: true }),
    });
  });

  it('answers an anonymous caller and stops answering with a message past the per-IP limit', async () => {
    const app = buildApp();

    for (let i = 0; i < 3; i++) {
      const res = await request(app).post('/ads/intent').set('cf-connecting-ip', '203.0.113.9').send(body);
      expect(res.status).toBe(200);
      expect(typeof res.body.message).toBe('string');
    }
    expect(chatCompletion).toHaveBeenCalledTimes(3);

    const limited = await request(app).post('/ads/intent').set('cf-connecting-ip', '203.0.113.9').send(body);
    expect(limited.status).toBe(200);
    expect(limited.body).toEqual({ message: null, commercial: false });
    expect(chatCompletion).toHaveBeenCalledTimes(3);

    // A different address has its own bucket.
    const other = await request(app).post('/ads/intent').set('cf-connecting-ip', '203.0.113.10').send(body);
    expect(other.status).toBe(200);
    expect(typeof other.body.message).toBe('string');
  });
});
