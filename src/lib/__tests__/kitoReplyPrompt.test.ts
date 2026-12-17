import { describe, it, expect } from 'vitest';
import { buildOpenerPrompt, sanitizeKitoOpener, buildKitoPrompt, sanitizeKitoReply, sanitizeTurns, scrub } from '@/lib/kitoReplyPrompt';

describe('kitoReplyPrompt', () => {
  it('builds a lesson opener around the scrubbed topic', () => {
    const p = buildOpenerPrompt('lesson', 'Photosynthesis, mail a@b.com');
    expect(p.user).toContain('Photosynthesis');
    expect(p.user).not.toContain('a@b.com');
    expect(p.system).toContain('lesson');
    expect(buildOpenerPrompt(undefined, undefined).user).toBe('Write the question.');
  });
  it('builds a step rephrase using earlier answers', () => {
    const p = buildOpenerPrompt('step', 'What are you studying?', [{ question: 'Grades?', answer: 'Average' }]);
    expect(p.user).toContain('Student: Average');
    expect(p.user).toContain('Setup question: What are you studying?');
  });
  it('accepts only one short question as an opener', () => {
    expect(sanitizeKitoOpener('"What do you want to get better at this year?"')).toBe('What do you want to get better at this year?');
    expect(sanitizeKitoOpener('Welcome to Learnrithm.')).toBeNull();
    expect(sanitizeKitoOpener('x'.repeat(190) + '?')).toBeNull();
  });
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
