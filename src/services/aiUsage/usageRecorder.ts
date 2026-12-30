/**
 * Per-feature AI usage recorder.
 *
 * Every LLM call records { feature, model, prompt/cached/completion tokens,
 * ok/failed, latency } into an in-memory aggregate keyed by
 * UTC day × feature × model (plus UTC hour × feature for spike detection).
 * Only counts are kept — never prompts, user text or keys.
 *
 * Feature resolution: explicit `feature` option → the enclosing
 * withAiFeature() scope → "untagged:<caller file>".
 *
 * Persistence lives in usageStore.ts (pending deltas are flushed to a raw
 * Mongo collection); this module is pure and side-effect free apart from
 * the in-memory maps, so it is easy to test.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

// ────────────────────────────────────────────────────────────────
// Feature scope
// ────────────────────────────────────────────────────────────────

const featureScope = new AsyncLocalStorage<string>();

/** Run `fn` with every LLM call inside it attributed to `feature`. */
export function withAiFeature<T>(feature: string, fn: () => T): T {
  return featureScope.run(feature, fn);
}

export function currentAiFeature(): string | undefined {
  return featureScope.getStore();
}

const SKIP_FRAME = /node_modules|node:internal|[\\/]aiUsage[\\/]|openaiService|langchain-chat-service|internal\/process/;

/** Best-effort caller file name (basename, no extension) from a stack string. */
export function callerFromStack(stack: string | undefined): string {
  if (!stack) return 'unknown';
  const lines = stack.split('\n').slice(1);
  for (const line of lines) {
    const m = line.match(/\(?([^\s()]+?\.(?:ts|js|mjs|cjs)):\d+:\d+\)?\s*$/);
    if (!m) continue;
    if (SKIP_FRAME.test(m[1])) continue;
    const base = m[1].split(/[\\/]/).pop() || 'unknown';
    return base.replace(/\.(ts|js|mjs|cjs)$/, '');
  }
  return 'unknown';
}

/**
 * Resolve the feature for a call. `stack` should be captured synchronously at
 * the wrapper's entry (new Error().stack) so the caller frame is present.
 */
export function resolveFeature(explicit: string | undefined, stack?: string): string {
  if (explicit) return explicit;
  const scoped = currentAiFeature();
  if (scoped) return scoped;
  return `untagged:${callerFromStack(stack)}`;
}

// ────────────────────────────────────────────────────────────────
// Pricing (USD per 1M tokens). Off-peak list prices; DeepSeek doubles
// at peak — we report the off-peak estimate (lower bound).
// ────────────────────────────────────────────────────────────────

export interface Price { input: number; cached: number; output: number }

const PRICES: Array<[RegExp, Price]> = [
  [/deepseek/i, { input: 0.15, cached: 0.003, output: 0.6 }],
  [/gpt-4o-mini/i, { input: 0.15, cached: 0.075, output: 0.6 }],
  [/gpt-4o/i, { input: 2.5, cached: 1.25, output: 10 }],
  [/gpt-5-nano/i, { input: 0.05, cached: 0.005, output: 0.4 }],
  [/gpt-5-mini/i, { input: 0.25, cached: 0.025, output: 2 }],
  [/gpt-5/i, { input: 1.25, cached: 0.125, output: 10 }],
  [/gpt-4\.1-mini/i, { input: 0.4, cached: 0.1, output: 1.6 }],
  [/glm-4\.5-flash|glm-4\.7-flash/i, { input: 0, cached: 0, output: 0 }],
  [/glm/i, { input: 0.6, cached: 0.11, output: 2.2 }],
  [/gemini.*flash-lite/i, { input: 0.1, cached: 0.025, output: 0.4 }],
  [/gemini.*flash/i, { input: 0.3, cached: 0.075, output: 2.5 }],
  [/gemini/i, { input: 1.25, cached: 0.31, output: 10 }],
];
/** Unknown models are priced like the default (DeepSeek) model. */
export const DEFAULT_PRICE: Price = { input: 0.15, cached: 0.003, output: 0.6 };

export function priceFor(model: string): Price {
  for (const [re, p] of PRICES) if (re.test(model)) return p;
  return DEFAULT_PRICE;
}

export function estimateCostUsd(model: string, promptTokens: number, cachedPromptTokens: number, completionTokens: number): number {
  const p = priceFor(model);
  const cached = Math.min(Math.max(cachedPromptTokens, 0), Math.max(promptTokens, 0));
  const miss = Math.max(promptTokens - cached, 0);
  return (miss * p.input + cached * p.cached + Math.max(completionTokens, 0) * p.output) / 1_000_000;
}

// ────────────────────────────────────────────────────────────────
// Usage normalization
// ────────────────────────────────────────────────────────────────

export interface NormalizedUsage {
  promptTokens: number;
  cachedPromptTokens: number;
  completionTokens: number;
  estimated: boolean;
}

/** Accepts DeepSeek / OpenAI-style `usage` and LangChain `tokenUsage` shapes. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function normalizeUsage(u: any): NormalizedUsage | null {
  if (!u || typeof u !== 'object') return null;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  const hit = n(u.prompt_cache_hit_tokens);
  const miss = n(u.prompt_cache_miss_tokens);
  let prompt = n(u.prompt_tokens) ?? n(u.promptTokens) ?? n(u.input_tokens);
  if (prompt === undefined && (hit !== undefined || miss !== undefined)) prompt = (hit ?? 0) + (miss ?? 0);
  const completion = n(u.completion_tokens) ?? n(u.completionTokens) ?? n(u.output_tokens);
  if (prompt === undefined && completion === undefined) return null;
  const cached = hit ?? n(u.prompt_tokens_details?.cached_tokens) ?? n(u.input_token_details?.cache_read) ?? 0;
  return { promptTokens: prompt ?? 0, cachedPromptTokens: cached, completionTokens: completion ?? 0, estimated: false };
}

/** ~4 characters per token. Used when a provider returns no usage. */
export function estimateTokens(text: string | undefined | null): number {
  return text ? Math.ceil(text.length / 4) : 0;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function estimateUsageFromText(messages: Array<{ content?: any }>, output: string): NormalizedUsage {
  const promptChars = messages.reduce((s, m) => s + (typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content ?? '').length), 0);
  return { promptTokens: Math.ceil(promptChars / 4), cachedPromptTokens: 0, completionTokens: estimateTokens(output), estimated: true };
}

// ────────────────────────────────────────────────────────────────
// Aggregation
// ────────────────────────────────────────────────────────────────

export interface UsageCounters {
  requests: number;
  failed: number;
  estimated: number;
  promptTokens: number;
  cachedPromptTokens: number;
  completionTokens: number;
  costUsd: number;
  latencyMs: number;
}

export interface DailyRow extends UsageCounters { day: string; feature: string; model: string }
export interface HourlyRow { hour: string; feature: string; costUsd: number; requests: number }

export interface UsageEvent {
  feature: string;
  model: string;
  usage: NormalizedUsage | null;
  ok: boolean;
  latencyMs: number;
  at?: number;
}

/** Daily rows are kept ~13 months so monthly and yearly reports work. */
export const RETENTION_DAYS = 400;

export function emptyCounters(): UsageCounters {
  return { requests: 0, failed: 0, estimated: 0, promptTokens: 0, cachedPromptTokens: 0, completionTokens: 0, costUsd: 0, latencyMs: 0 };
}

export function addCounters(a: UsageCounters, b: UsageCounters): UsageCounters {
  return {
    requests: a.requests + b.requests,
    failed: a.failed + b.failed,
    estimated: a.estimated + b.estimated,
    promptTokens: a.promptTokens + b.promptTokens,
    cachedPromptTokens: a.cachedPromptTokens + b.cachedPromptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    costUsd: a.costUsd + b.costUsd,
    latencyMs: a.latencyMs + b.latencyMs,
  };
}

export const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const utcHour = (ms: number) => new Date(ms).toISOString().slice(0, 13);

/**
 * Holds rows not yet persisted (pending) plus everything seen by this
 * process (local), both keyed day|feature|model.
 */
export class UsageAggregator {
  pending = new Map<string, DailyRow>();
  pendingHourly = new Map<string, HourlyRow>();
  local = new Map<string, DailyRow>();
  localHourly = new Map<string, HourlyRow>();

  record(ev: UsageEvent): void {
    const at = ev.at ?? Date.now();
    const u = ev.usage ?? { promptTokens: 0, cachedPromptTokens: 0, completionTokens: 0, estimated: false };
    const cost = estimateCostUsd(ev.model, u.promptTokens, u.cachedPromptTokens, u.completionTokens);
    const delta: UsageCounters = {
      requests: 1,
      failed: ev.ok ? 0 : 1,
      estimated: u.estimated ? 1 : 0,
      promptTokens: u.promptTokens,
      cachedPromptTokens: u.cachedPromptTokens,
      completionTokens: u.completionTokens,
      costUsd: cost,
      latencyMs: Math.max(0, Math.round(ev.latencyMs)),
    };
    const day = utcDay(at);
    const key = `${day}|${ev.feature}|${ev.model}`;
    for (const map of [this.pending, this.local]) {
      const prev = map.get(key) ?? { day, feature: ev.feature, model: ev.model, ...emptyCounters() };
      map.set(key, { day, feature: ev.feature, model: ev.model, ...addCounters(prev, delta) });
    }
    const hour = utcHour(at);
    const hk = `${hour}|${ev.feature}`;
    for (const map of [this.pendingHourly, this.localHourly]) {
      const prev = map.get(hk) ?? { hour, feature: ev.feature, costUsd: 0, requests: 0 };
      map.set(hk, { hour, feature: ev.feature, costUsd: prev.costUsd + cost, requests: prev.requests + 1 });
    }
    this.prune(at);
  }

  /** Take and clear pending deltas (to persist). */
  drain(): { daily: DailyRow[]; hourly: HourlyRow[] } {
    const out = { daily: [...this.pending.values()], hourly: [...this.pendingHourly.values()] };
    this.pending.clear();
    this.pendingHourly.clear();
    return out;
  }

  /** Put deltas back after a failed flush. */
  restore(rows: { daily: DailyRow[]; hourly: HourlyRow[] }): void {
    for (const r of rows.daily) {
      const key = `${r.day}|${r.feature}|${r.model}`;
      const prev = this.pending.get(key) ?? { day: r.day, feature: r.feature, model: r.model, ...emptyCounters() };
      this.pending.set(key, { day: r.day, feature: r.feature, model: r.model, ...addCounters(prev, r) });
    }
    for (const r of rows.hourly) {
      const hk = `${r.hour}|${r.feature}`;
      const prev = this.pendingHourly.get(hk) ?? { hour: r.hour, feature: r.feature, costUsd: 0, requests: 0 };
      this.pendingHourly.set(hk, { hour: r.hour, feature: r.feature, costUsd: prev.costUsd + r.costUsd, requests: prev.requests + r.requests });
    }
  }

  private prune(now: number): void {
    const minDay = utcDay(now - RETENTION_DAYS * 86_400_000);
    for (const [k, r] of this.local) if (r.day < minDay) this.local.delete(k);
    const minHour = utcHour(now - 8 * 86_400_000);
    for (const [k, r] of this.localHourly) if (r.hour < minHour) this.localHourly.delete(k);
  }
}

export const aggregator = new UsageAggregator();

/** Listeners (e.g. the store's lazy flush timer). */
const listeners: Array<() => void> = [];
export function onUsageRecorded(fn: () => void): void { listeners.push(fn); }

/** Record one LLM call. Never throws. */
export function recordAiUsage(ev: UsageEvent): void {
  try {
    aggregator.record(ev);
    for (const l of listeners) l();
  } catch {
    /* usage tracking must never break an AI call */
  }
}
