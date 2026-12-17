import { describe, it, expect } from 'vitest';
import { buildKitoPrompt, sanitizeKitoReply, sanitizeTurns, scrub } from '@/lib/kitoReplyPrompt';

describe('kitoReplyPrompt', () => {
  it('strips emails and phone numbers', () => {
    expect(scrub('mail me at a.b@x.com or +234 803 555 1234', 200)).toBe('mail me at [email] or [number]');
  });
  it('drops empty turns and keeps the last six', () => {
    const turns = Array.from({ length: 9 }, (_, i) => ({ question: `q${i}`, answer: `a${i}` }));
    const out = sanitizeTurns([{ question: '', answer: 'x' }, ...turns]);
    expect(out).toHaveLength(6);
    expect(out[5]).toEqual({ question: 'q8', answer: 'a8' });
    expect(sanitizeTurns('nope')).toEqual([]);
  });
  it('builds a prompt ending with the last answer', () => {
    expect(buildKitoPrompt([{ question: 'Subject?', answer: 'Biology' }])).toContain('Student answered: Biology');
  });
  it('cleans replies and rejects junk', () => {
    expect(sanitizeKitoReply('"**Nice**, Biology it is."')).toBe('Nice, Biology it is.');
    expect(sanitizeKitoReply('')).toBeNull();
    expect(sanitizeKitoReply(42)).toBeNull();
  });
});
