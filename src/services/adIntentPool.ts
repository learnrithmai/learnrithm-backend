/**
 * Ad-intent message pool.
 *
 * The app waits 2.5s for POST /ads/intent and then gives up on the AI message.
 * A model call per request could not meet that: in a live sample of 144 calls
 * (2026-11-24) the median took 3.7s, 56% were over 2.5s and 36% timed out
 * with no message.
 *
 * Most calls carry no per-user text, only a placeholder turn plus the screen
 * (and sometimes its topic), so the answer depends on that input alone. For
 * those, sentences are written AHEAD of time, a batch per model call, and a
 * request just takes one off the queue: no model call on the request path.
 *
 *  - Each queued sentence is handed out once.
 *  - A batch is filtered so no sentence reads like another queued or recently
 *    served one (isTooSimilar).
 *  - The queue is topped up in the background when it runs low.
 *  - If the queue is empty (traffic outran the refill) a recently served
 *    sentence is reused rather than making the caller wait.
 *  - Only the very first request for an input waits on a model call.
 *
 * In memory, per process (the backend runs as a single container instance).
 */
import {
  BATCH_SIZE,
  isTooSimilar,
} from "@/lib/adIntentPrompt";

export type IntentResult = { message: string | null; commercial: boolean };
export type BatchResult = { messages: string[]; commercial: boolean };

export interface IntentGenerators {
  /** One sentence, on the request path (first request for an input only). */
  single: (prompt: string) => Promise<IntentResult>;
  /** BATCH_SIZE sentences, in the background. */
  batch: (prompt: string, count: number) => Promise<BatchResult>;
}

/** Top the queue up when it falls below this. */
const LOW_WATER = 8;
/** Stop refilling at this many queued sentences. */
const QUEUE_TARGET = 24;
/** Served sentences remembered per input, for de-duplication and reuse. */
const RECENT_MAX = 80;
/** Distinct inputs kept; the least recently used is dropped beyond this. */
const MAX_KEYS = 400;
/** Batch calls in a row that added nothing before a refill gives up. */
const MAX_EMPTY_BATCHES = 2;
/** After a refill that added nothing, wait this long before trying again, so
 * an input whose batches keep failing does not cost a model call per request. */
const REFILL_COOLDOWN_MS = 60000;

interface Entry {
  queue: string[];
  recent: string[];
  commercial: boolean;
  refill: Promise<void> | null;
  refillAfter: number;
  touched: number;
}

const entries = new Map<string, Entry>();

function entryFor(key: string): Entry {
  let entry = entries.get(key);
  if (!entry) {
    entry = { queue: [], recent: [], commercial: false, refill: null, refillAfter: 0, touched: Date.now() };
    entries.set(key, entry);
    if (entries.size > MAX_KEYS) {
      let oldestKey: string | null = null;
      let oldest = Infinity;
      for (const [k, e] of entries) {
        if (k !== key && e.touched < oldest) {
          oldest = e.touched;
          oldestKey = k;
        }
      }
      if (oldestKey) entries.delete(oldestKey);
    }
  }
  entry.touched = Date.now();
  return entry;
}

function remember(entry: Entry, message: string) {
  entry.recent.push(message);
  if (entry.recent.length > RECENT_MAX) entry.recent.shift();
}

function refill(key: string, entry: Entry, generators: IntentGenerators): Promise<void> {
  if (entry.refill) return entry.refill;
  if (Date.now() < entry.refillAfter) return Promise.resolve();
  entry.refill = (async () => {
    let emptyBatches = 0;
    let addedTotal = 0;
    while (entry.queue.length < QUEUE_TARGET && emptyBatches < MAX_EMPTY_BATCHES) {
      let batch: BatchResult;
      try {
        batch = await generators.batch(key, BATCH_SIZE);
      } catch {
        break;
      }
      let added = 0;
      for (const message of batch.messages) {
        if (isTooSimilar(message, [...entry.recent, ...entry.queue])) continue;
        entry.queue.push(message);
        added++;
      }
      if (added > 0) entry.commercial = batch.commercial;
      addedTotal += added;
      emptyBatches = added > 0 ? 0 : emptyBatches + 1;
    }
    if (addedTotal === 0) {
      entry.refillAfter = Date.now() + REFILL_COOLDOWN_MS;
      onRefillFailed?.(key);
    }
  })().finally(() => {
    entry.refill = null;
  });
  return entry.refill;
}

/**
 * A sentence for this input (the exact prompt text is the pool key).
 * Resolves at once whenever anything is queued or was served before.
 */
export async function takeIntent(prompt: string, generators: IntentGenerators): Promise<IntentResult> {
  const entry = entryFor(prompt);

  const queued = entry.queue.shift();
  if (queued !== undefined) {
    remember(entry, queued);
    if (entry.queue.length < LOW_WATER) void refill(prompt, entry, generators);
    return { message: queued, commercial: entry.commercial };
  }

  void refill(prompt, entry, generators);

  if (entry.recent.length > 0) {
    // Queue ran dry: reuse a served sentence now rather than make the caller
    // wait on a model call it would time out on. Not the last few handed out.
    const pickable = entry.recent.length > 6 ? entry.recent.slice(0, -5) : entry.recent;
    const message = pickable[Math.floor(Math.random() * pickable.length)];
    return { message, commercial: entry.commercial };
  }

  // First request ever for this input: one model call on the request path.
  const first = await generators.single(prompt);
  if (first.message) {
    remember(entry, first.message);
    entry.commercial = first.commercial;
  }
  return first;
}

/**
 * Fill the queues for inputs known ahead of time, one input after another so
 * boot does not fire a burst of model calls. Never throws.
 */
export function prewarmIntents(prompts: string[], generators: IntentGenerators): Promise<void> {
  return prompts.reduce<Promise<void>>(
    (chain, prompt) =>
      chain.then(() => refill(prompt, entryFor(prompt), generators)).catch(() => undefined),
    Promise.resolve(),
  );
}

/** Called when a refill added nothing (for logging). */
let onRefillFailed: ((key: string) => void) | null = null;
export function setRefillFailureListener(listener: ((key: string) => void) | null): void {
  onRefillFailed = listener;
}

/** Test hook. */
export function resetIntentPool(): void {
  entries.clear();
}

/** For tests and diagnostics. */
export function intentPoolStats(prompt: string): { queued: number; served: number } | null {
  const entry = entries.get(prompt);
  return entry ? { queued: entry.queue.length, served: entry.recent.length } : null;
}
