import { describe, it, expect } from 'vitest';
import {
  isScreenKind,
  sanitizeScreenData,
  buildScreenOpenerPrompt,
  buildScreenReplyPrompt,
  MAX_DATA_KEYS,
} from '@/lib/kitoReplyPrompt';

describe('Kito screen exchanges', () => {
  it('recognises the screen kinds only', () => {
    for (const k of ['league', 'streak', 'achievements', 'exam', 'study_summary', 'assignment_result', 'scan']) {
      expect(isScreenKind(k)).toBe(true);
    }
    expect(isScreenKind('lesson')).toBe(false);
    expect(isScreenKind(undefined)).toBe(false);
  });
  it('keeps a flat, size-limited payload', () => {
    const big: Record<string, unknown> = {};
    for (let i = 0; i < 30; i++) big[`k${i}`] = i;
    expect(Object.keys(sanitizeScreenData(big))).toHaveLength(MAX_DATA_KEYS);
    const out = sanitizeScreenData({
      rank: 4,
      tier: 'Gold',
      nested: { a: 1 },
      list: [1, 2],
      'bad key': 1,
      nan: NaN,
      today: true,
      note: 'mail a@b.com ' + 'x'.repeat(200),
    });
    expect(out.rank).toBe(4);
    expect(out.tier).toBe('Gold');
    expect(out.today).toBe(true);
    expect(out).not.toHaveProperty('nested');
    expect(out).not.toHaveProperty('list');
    expect(out).not.toHaveProperty('bad key');
    expect(out).not.toHaveProperty('nan');
    expect(String(out.note)).not.toContain('a@b.com');
    expect(String(out.note).length).toBeLessThanOrEqual(80);
    expect(sanitizeScreenData('x')).toEqual({});
    expect(sanitizeScreenData([1])).toEqual({});
  });
  it('builds an opener from the facts and forbids invented numbers', () => {
    const p = buildScreenOpenerPrompt('league', { xp_to_next_tier: 42, next_tier: 'Platinum' });
    expect(p.user).toContain('xp to next tier: 42');
    expect(p.user).toContain('Platinum');
    expect(p.system).toContain('Never invent');
    expect(p.system).toContain('league');
  });
  it('builds a reply with facts and the exchange', () => {
    const r = buildScreenReplyPrompt('streak', { current_streak: 6 }, [
      { question: 'Keep your 6-day streak going?', answer: 'Yes, 10 minutes now' },
    ]);
    expect(r).toContain('current streak: 6');
    expect(r).toContain('Student answered: Yes, 10 minutes now');
    expect(r).toContain('Never invent');
  });
});
