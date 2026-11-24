/**
 * The ad-intent pool must answer without a model call on the request path
 * once an input has been seen, hand each queued sentence out once, and keep
 * near-identical sentences out of the queue.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  intentPoolStats,
  prewarmIntents,
  resetIntentPool,
  takeIntent,
  type IntentGenerators,
} from '../adIntentPool';
import { isTooSimilar, parseBatchMessages, wordOverlap } from '../../lib/adIntentPrompt';

const VARIED = [
  'How do plants turn sunlight into food?',
  'Explain chlorophyll to me in simple terms',
  'I am revising the light reactions for tomorrow',
  'Could you list the stages of the Calvin cycle?',
  'Show me why leaves need carbon dioxide',
  'What happens to water inside a chloroplast?',
  'Help me remember where glucose gets made',
  'My notes on stomata still confuse me a little',
  'Walk me through oxygen release step by step',
  'Why does photosynthesis slow down at night?',
  'Quiz practice on energy conversion would help me',
  'Is there an easy way to memorise the equation?',
];

function fakeGenerators(batches: string[][]): IntentGenerators & { single: ReturnType<typeof vi.fn>; batch: ReturnType<typeof vi.fn> } {
  let call = 0;
  return {
    single: vi.fn(async () => ({ message: 'First answer written on the request path', commercial: false })),
    batch: vi.fn(async () => ({ messages: batches[Math.min(call++, batches.length - 1)] ?? [], commercial: false })),
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('adIntentPool', () => {
  beforeEach(() => resetIntentPool());

  it('waits on the model only for the first request, then serves from the queue', async () => {
    const gen = fakeGenerators([VARIED, []]);
    const first = await takeIntent('quiz on photosynthesis', gen);
    expect(first.message).toBe('First answer written on the request path');
    expect(gen.single).toHaveBeenCalledTimes(1);
    await settle();
    await settle();

    const served: string[] = [];
    for (let i = 0; i < 4; i++) served.push((await takeIntent('quiz on photosynthesis', gen)).message as string);

    expect(gen.single).toHaveBeenCalledTimes(1); // no model call on the request path
    expect(new Set(served).size).toBe(4); // each queued sentence is handed out once
    served.forEach((m) => expect(VARIED).toContain(m));
  });

  it('keeps near-identical sentences out of the queue', async () => {
    const gen = fakeGenerators([
      [
        'How do plants turn sunlight into food?',
        'How do plants turn sunlight into food',
        'How do plants turn the sunlight into their food?',
        'How do bees find flowers so quickly?',
        'Explain chlorophyll to me in simple terms',
      ],
      [],
    ]);
    await prewarmIntents(['k'], gen);
    // The exact repeat, the near-repeat and the same-opening sentence are dropped.
    expect(intentPoolStats('k')).toEqual({ queued: 2, served: 0 });
  });

  it('reuses a served sentence at once when the queue runs dry', async () => {
    const gen = fakeGenerators([VARIED.slice(0, 2), [], []]);
    await prewarmIntents(['k'], gen);
    const a = await takeIntent('k', gen);
    const b = await takeIntent('k', gen);
    await settle();
    const c = await takeIntent('k', gen); // queue is empty now
    expect([a.message, b.message]).toContain(c.message);
    expect(gen.single).not.toHaveBeenCalled();
  });

  it('does not retry a failing refill on every request', async () => {
    const gen = fakeGenerators([[]]); // every batch comes back empty
    await prewarmIntents(['k'], gen);
    const callsAfterFirstRefill = gen.batch.mock.calls.length;
    expect(callsAfterFirstRefill).toBe(2);
    for (let i = 0; i < 5; i++) await takeIntent('k', gen);
    await settle();
    expect(gen.batch.mock.calls.length).toBe(callsAfterFirstRefill);
  });

  it('keeps separate queues per input', async () => {
    const gen = fakeGenerators([VARIED, []]);
    await prewarmIntents(['a'], gen);
    expect(intentPoolStats('a')?.queued).toBeGreaterThan(0);
    expect(intentPoolStats('b')).toBeNull();
  });
});

describe('ad-intent helpers', () => {
  it('measures word overlap and flags look-alikes', () => {
    expect(wordOverlap('I need help with algebra homework', 'I need help with algebra homework')).toBe(1);
    expect(wordOverlap('Explain chlorophyll simply', 'Where do rivers begin')).toBe(0);
    expect(isTooSimilar('Can you explain fractions?', ['Can you show me decimals?'])).toBe(true); // same opening
    expect(isTooSimilar('Fractions still confuse me', ['Can you show me decimals?'])).toBe(false);
  });

  it('parses a batch answer and drops junk', () => {
    expect(parseBatchMessages(JSON.stringify({ messages: ['One good sentence', '', 7, '  Another one  '], commercial: false }))).toEqual({
      messages: ['One good sentence', 'Another one'],
      commercial: false,
    });
    expect(parseBatchMessages('not json')).toEqual({ messages: [], commercial: false });
    // Cut off mid-list (model ran out of output tokens): keep what was finished.
    expect(
      parseBatchMessages('{"messages":["How do plants make food?","Explain the \\"light\\" stage","I am revising chloro'),
    ).toEqual({ messages: ['How do plants make food?', 'Explain the "light" stage'], commercial: false });
  });
});
