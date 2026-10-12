// tests/services/aiFailurePath.spec.ts
//
// BUG-013/018 failure-path hardening (2026-10-12):
//  1. transient upstream failures (429/5xx/connection/timeout) are retried by
//     the OpenAI service with capped backoff — not turned into instant job failures;
//  2. non-transient errors (400 validation, auth, truncation) still fast-fail.
// (Controller-level failure paths live in tests/controllers/courseGenerationFailure.spec.ts.)

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request, Response } from 'express';

const { createSpy } = vi.hoisted(() => ({ createSpy: vi.fn() }));

vi.mock('openai', () => ({
  // getOpenAI() does `const { default: OpenAIClient } = await import("openai")`
  default: class {
    chat = { completions: { create: createSpy } };
  },
}));

vi.mock('../../src/utils/aiServiceMonitoring', () => ({
  monitoredAICall: async (_p: string, _e: string, fn: () => any) => fn(),
  trackTokenUsage: vi.fn(),
  monitorAIStreaming: (_p: string, _e: string, onToken: any, onError: any, onDone: any) => ({ onToken, onError, onDone }),
}));

vi.mock('../../src/config/openai/openaiConfig', () => ({
  openaiConfig: { apiKey: 'test-key', model: 'gpt-4o-mini', temperature: 0.7, maxTokens: 4000 },
  getCompletionTokenLimit: (model: string) => (model.includes('gpt-4o') ? 16384 : 4096),
}));

vi.mock('../../src/utils/chalkLogger', () => ({
  default: {
    info: vi.fn(), success: vi.fn(), warning: vi.fn(), error: vi.fn(),
    debug: vi.fn(), warn: vi.fn(),
  },
}));

import openaiService, { isTransientAIError } from '../../src/services/openai/openaiService';

// ---------------------------------------------------------------------------
// isTransientAIError
// ---------------------------------------------------------------------------

describe('isTransientAIError', () => {
  it('treats upstream 429/5xx as transient', () => {
    for (const status of [429, 500, 502, 503, 504, 529]) {
      const err = Object.assign(new Error('upstream'), { status });
      expect(isTransientAIError(err)).toBe(true);
    }
  });

  it('treats connection/timeout errors as transient (openai v4 names + node codes)', () => {
    expect(isTransientAIError(Object.assign(new Error('timeout'), { name: 'APIConnectionTimeoutError' }))).toBe(true);
    expect(isTransientAIError(Object.assign(new Error('conn'), { name: 'APIConnectionError' }))).toBe(true);
    expect(isTransientAIError(Object.assign(new Error('reset'), { code: 'ECONNRESET' }))).toBe(true);
    expect(isTransientAIError(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }))).toBe(true);
  });

  it('treats non-transient errors as fatal (400s, auth, truncation)', () => {
    expect(isTransientAIError(Object.assign(new Error('bad request'), { status: 400 }))).toBe(false);
    expect(isTransientAIError(Object.assign(new Error('unauthorized'), { status: 401 }))).toBe(false);
    expect(isTransientAIError(new Error('OpenAI response was truncated'))).toBe(false);
    expect(isTransientAIError('not even an error')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// chatCompletion retry behaviour through the mocked OpenAI client
// ---------------------------------------------------------------------------

function okResponse(content = '{"ok":true}') {
  return {
    model: 'gpt-4o-mini',
    choices: [{ message: { content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  };
}

describe('chatCompletion failure handling', () => {
  beforeEach(() => {
    createSpy.mockReset();
  });

  it('retries a transient 429 and succeeds', async () => {
    createSpy.mockRejectedValueOnce(Object.assign(new Error('rate limited'), { status: 429 }));
    createSpy.mockResolvedValueOnce(okResponse());

    const result = await openaiService.chatCompletion(
      [{ role: 'user', content: 'hi' }],
      { retries: 2 },
    );

    expect(result.content).toBe('{"ok":true}');
    expect(createSpy).toHaveBeenCalledTimes(2);
  });

  it('retries a transient upstream 500 and succeeds (previously failed instantly)', async () => {
    createSpy.mockRejectedValueOnce(Object.assign(new Error('bad gateway'), { status: 502 }));
    createSpy.mockResolvedValueOnce(okResponse());

    const result = await openaiService.chatCompletion(
      [{ role: 'user', content: 'hi' }],
      { retries: 2 },
    );

    expect(result.content).toBe('{"ok":true}');
    expect(createSpy).toHaveBeenCalledTimes(2);
  });

  it('retries a dropped connection (ECONNRESET) and succeeds', async () => {
    createSpy.mockRejectedValueOnce(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));
    createSpy.mockResolvedValueOnce(okResponse());

    const result = await openaiService.chatCompletion([{ role: 'user', content: 'hi' }], { retries: 2 });
    expect(result.content).toBe('{"ok":true}');
    expect(createSpy).toHaveBeenCalledTimes(2);
  });

  it('exhausts retries on persistent 5xx and throws a clean Error (bounded, no hang)', async () => {
    createSpy.mockRejectedValue(Object.assign(new Error('service unavailable'), { status: 503 }));

    await expect(
      openaiService.chatCompletion([{ role: 'user', content: 'hi' }], { retries: 1 }),
    ).rejects.toThrow(/service unavailable/);
    expect(createSpy).toHaveBeenCalledTimes(2); // initial + 1 retry, then stops
  });

  it('does NOT retry non-transient 400 validation errors', async () => {
    createSpy.mockRejectedValue(Object.assign(new Error('max_tokens is too large'), { status: 400 }));

    await expect(
      openaiService.chatCompletion([{ role: 'user', content: 'hi' }], { retries: 3 }),
    ).rejects.toThrow(/max_tokens/);
    expect(createSpy).toHaveBeenCalledTimes(1);
  });
});
