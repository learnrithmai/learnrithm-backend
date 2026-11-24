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
import { SYSTEM_PROMPT, buildBatchInstruction, buildIntentPrompt } from '../../lib/adIntentPrompt';
import { resetIntentPool } from '../../services/adIntentPool';

const { chatCompletion } = vi.hoisted(() => {
  // Read once when the limiter module loads, so it must be set before imports.
  process.env.ADS_INTENT_RATE_LIMIT_PER_HOUR = '3';
  return { chatCompletion: vi.fn() };
});
vi.mock('@/services/openai/openaiService', () => ({
  default: { chatCompletion: (...args: unknown[]) => chatCompletion(...args) },
}));

type ChatMessage = { role: string; content: string };

/** Model stand-in: a single sentence, or a list for a BATCH MODE call. */
function modelAnswers(single: string, batch: string[] = []) {
  chatCompletion.mockImplementation(async (messages: ChatMessage[]) => ({
    content: messages[0].content.includes('BATCH MODE')
      ? JSON.stringify({ messages: batch, commercial: false })
      : JSON.stringify({ message: single, commercial: false }),
  }));
}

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
    resetIntentPool();
  });

  it('answers an anonymous caller and returns the no-message shape past the per-IP limit', async () => {
    modelAnswers('I am choosing a grade level for my study plan');
    const app = buildApp();

    for (let i = 0; i < 3; i++) {
      const res = await request(app).post('/ads/intent').set('cf-connecting-ip', '203.0.113.9').send(body);
      expect(res.status).toBe(200);
      expect(typeof res.body.message).toBe('string');
    }

    const callsBefore = chatCompletion.mock.calls.length;
    const limited = await request(app).post('/ads/intent').set('cf-connecting-ip', '203.0.113.9').send(body);
    expect(limited.status).toBe(200);
    expect(limited.body).toEqual({ message: null, commercial: false });
    // A limited request never reaches the handler.
    expect(chatCompletion.mock.calls.length).toBe(callsBefore);

    // A different address has its own bucket.
    const other = await request(app).post('/ads/intent').set('cf-connecting-ip', '203.0.113.10').send(body);
    expect(other.status).toBe(200);
    expect(typeof other.body.message).toBe('string');
  });
});

describe('ad-intent message content', () => {
  beforeEach(() => {
    chatCompletion.mockReset();
    resetIntentPool();
  });

  it('passes a study-help sentence through (the old guard nulled tutoring/homework terms)', async () => {
    modelAnswers('I need homework help with basic algebra before my test prep');
    const res = await request(buildApp())
      .post('/ads/intent')
      .set('cf-connecting-ip', '203.0.113.20')
      .send({ messages: [{ role: 'user', content: 'Learnrithm study app' }], context: 'user is answering quiz questions on basic algebra' });
    expect(res.body).toEqual({
      message: 'I need homework help with basic algebra before my test prep',
      commercial: false,
    });
  });

  it('answers a real conversation directly and does not pool it', async () => {
    modelAnswers('Which scientific calculator suits an engineering class?', ['should never be used']);
    const convo = {
      messages: [
        { role: 'user', content: 'which scientific calculator should I buy for my engineering class?' },
        { role: 'assistant', content: 'It depends on what your course allows in exams.' },
      ],
    };
    const res = await request(buildApp()).post('/ads/intent').set('cf-connecting-ip', '203.0.113.21').send(convo);
    expect(res.body.message).toBe('Which scientific calculator suits an engineering class?');
    // No batch call was made for a per-user conversation.
    const batchCalls = chatCompletion.mock.calls.filter(([m]) => (m as ChatMessage[])[0].content.includes('BATCH MODE'));
    const forThisConversation = batchCalls.filter(([m]) => (m as ChatMessage[])[1].content.includes('calculator'));
    expect(forThisConversation).toHaveLength(0);
  });

  it('tells the model to describe the real topic, speak as the learner and invent nothing', () => {
    expect(SYSTEM_PROMPT).toContain('ACADEMIC HELP');
    expect(SYSTEM_PROMPT).toContain('Never invent shopping interest');
    expect(SYSTEM_PROMPT).toContain('NO INVENTED DETAILS');
    expect(SYSTEM_PROMPT).toContain('Never speak TO the learner');
    // The expo harness extracts the template literal by regex.
    expect(SYSTEM_PROMPT).not.toContain('`');
    expect(buildBatchInstruction(12)).toContain('Write 12 DIFFERENT sentences');
    expect(
      buildIntentPrompt([{ role: 'user', content: 'Learnrithm study app' }], 'user is reading a lesson about photosynthesis'),
    ).toBe('user: Learnrithm study app\nContext: the user is currently on: user is reading a lesson about photosynthesis');
  });
});
