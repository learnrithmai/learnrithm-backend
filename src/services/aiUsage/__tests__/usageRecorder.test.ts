import { describe, it, expect } from 'vitest';
import {
  estimateCostUsd, normalizeUsage, priceFor, DEFAULT_PRICE, UsageAggregator, resolveFeature, withAiFeature,
  callerFromStack, estimateUsageFromText, RETENTION_DAYS,
} from '../usageRecorder';

describe('cost calc', () => {
  it('prices DeepSeek with cache-hit discount', () => {
    // 1M miss + 1M hit + 1M out = 0.15 + 0.003 + 0.6
    expect(estimateCostUsd('deepseek-flash', 2_000_000, 1_000_000, 1_000_000)).toBeCloseTo(0.753, 9);
    // per-token figures from the bill
    expect(estimateCostUsd('deepseek-chat', 1, 0, 0)).toBeCloseTo(0.00000015, 15);
    expect(estimateCostUsd('deepseek-chat', 1, 1, 0)).toBeCloseTo(0.000000003, 15);
    expect(estimateCostUsd('deepseek-chat', 0, 0, 1)).toBeCloseTo(0.0000006, 15);
  });
  it('clamps cached to prompt and falls back for unknown models', () => {
    expect(estimateCostUsd('deepseek', 10, 50, 0)).toBeCloseTo(10 * 0.003 / 1e6, 15);
    expect(priceFor('mystery-model')).toEqual(DEFAULT_PRICE);
    expect(priceFor('gpt-4o-mini').input).toBe(0.15);
    expect(priceFor('gpt-4o').input).toBe(2.5);
  });
});

describe('normalizeUsage', () => {
  it('reads DeepSeek cache fields', () => {
    expect(normalizeUsage({ prompt_tokens: 100, completion_tokens: 20, prompt_cache_hit_tokens: 60, prompt_cache_miss_tokens: 40 }))
      .toEqual({ promptTokens: 100, cachedPromptTokens: 60, completionTokens: 20, estimated: false });
  });
  it('reads OpenAI cached_tokens and LangChain usage_metadata', () => {
    expect(normalizeUsage({ prompt_tokens: 50, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 30 } })?.cachedPromptTokens).toBe(30);
    expect(normalizeUsage({ input_tokens: 9, output_tokens: 3, input_token_details: { cache_read: 4 } }))
      .toEqual({ promptTokens: 9, cachedPromptTokens: 4, completionTokens: 3, estimated: false });
  });
  it('returns null when absent', () => {
    expect(normalizeUsage(undefined)).toBeNull();
    expect(normalizeUsage({})).toBeNull();
  });
  it('estimates from text length', () => {
    expect(estimateUsageFromText([{ content: 'abcdefgh' }], 'abcd')).toEqual({ promptTokens: 2, cachedPromptTokens: 0, completionTokens: 1, estimated: true });
  });
});

describe('feature tagging', () => {
  it('explicit wins, then scope, then untagged:<caller>', () => {
    const stack = 'Error\n    at OpenAIService.chatCompletion (/app/src/services/openai/openaiService.ts:10:5)\n    at foo (/app/src/controllers/fooController.ts:22:9)';
    expect(resolveFeature('x', stack)).toBe('x');
    expect(withAiFeature('scoped', () => resolveFeature(undefined, stack))).toBe('scoped');
    expect(resolveFeature(undefined, stack)).toBe('untagged:fooController');
    expect(resolveFeature(undefined, undefined)).toBe('untagged:unknown');
  });
  it('scope survives awaits', async () => {
    const f = await withAiFeature('async_scope', async () => { await new Promise((r) => setTimeout(r, 1)); return resolveFeature(undefined); });
    expect(f).toBe('async_scope');
  });
  it('skips node_modules frames', () => {
    expect(callerFromStack('Error\n    at x (/app/node_modules/openai/core.js:1:1)\n    at y (file:///app/dist/services/quiz/qotd.js:3:4)')).toBe('qotd');
  });
});

describe('aggregation', () => {
  const day1 = Date.parse('2026-12-29T23:59:00Z');
  const day2 = Date.parse('2026-12-30T00:01:00Z');
  const usage = { promptTokens: 1000, cachedPromptTokens: 400, completionTokens: 200, estimated: false };

  it('aggregates per day × feature × model and rolls over at UTC midnight', () => {
    const a = new UsageAggregator();
    a.record({ feature: 'qotd', model: 'deepseek-flash', usage, ok: true, latencyMs: 100, at: day1 });
    a.record({ feature: 'qotd', model: 'deepseek-flash', usage, ok: false, latencyMs: 50, at: day1 });
    a.record({ feature: 'qotd', model: 'deepseek-flash', usage, ok: true, latencyMs: 10, at: day2 });
    a.record({ feature: 'ai_chat', model: 'gpt-4o-mini', usage: null, ok: false, latencyMs: 5, at: day2 });
    const r1 = a.local.get('2026-12-29|qotd|deepseek-flash')!;
    expect(r1.requests).toBe(2);
    expect(r1.failed).toBe(1);
    expect(r1.promptTokens).toBe(2000);
    expect(r1.cachedPromptTokens).toBe(800);
    expect(r1.costUsd).toBeCloseTo(2 * estimateCostUsd('deepseek-flash', 1000, 400, 200), 12);
    expect(a.local.get('2026-12-30|qotd|deepseek-flash')!.requests).toBe(1);
    expect(a.local.get('2026-12-30|ai_chat|gpt-4o-mini')!.costUsd).toBe(0);
    expect(a.localHourly.get('2026-12-29T23|qotd')!.requests).toBe(2);
  });

  it('drain clears pending only; restore puts deltas back', () => {
    const a = new UsageAggregator();
    a.record({ feature: 'f', model: 'm', usage, ok: true, latencyMs: 1, at: day1 });
    const batch = a.drain();
    expect(batch.daily).toHaveLength(1);
    expect(a.pending.size).toBe(0);
    expect(a.local.size).toBe(1);
    a.restore(batch);
    a.record({ feature: 'f', model: 'm', usage, ok: true, latencyMs: 1, at: day1 });
    expect(a.pending.get('2026-12-29|f|m')!.requests).toBe(2);
  });

  it(`prunes local rows older than ${RETENTION_DAYS} days`, () => {
    const a = new UsageAggregator();
    a.record({ feature: 'old', model: 'm', usage, ok: true, latencyMs: 1, at: day1 - (RETENTION_DAYS + 5) * 86_400_000 });
    a.record({ feature: 'new', model: 'm', usage, ok: true, latencyMs: 1, at: day1 });
    expect([...a.local.values()].map((r) => r.feature)).toEqual(['new']);
  });
});
