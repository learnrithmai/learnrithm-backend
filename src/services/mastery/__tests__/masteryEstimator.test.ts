import { describe, expect, it, vi } from 'vitest';
import { estimateMastery } from '@/services/mastery/masteryEstimator';
import type { EvidenceLike } from '@/services/mastery/masteryTypes';

const ev = (over: Partial<EvidenceLike> = {}): EvidenceLike => ({ score: null, correct: null, weight: 1, observedAt: new Date(), ...over });

describe('estimateMastery — invariants', () => {
  it('is bounded in [0,1]', () => {
    for (let i = 0; i < 50; i++) {
      const m = estimateMastery(Array.from({ length: 5 }, () => ev({ correct: Math.random() > 0.5 }))).mastery;
      expect(m).toBeGreaterThanOrEqual(0);
      expect(m).toBeLessThanOrEqual(1);
    }
  });
  it('is deterministic (same inputs + same clock → same output)', () => {
    const now = Date.now();
    const spy = vi.spyOn(Date, 'now').mockReturnValue(now);
    const xs = [ev({ correct: true }), ev({ correct: false }), ev({ score: 0.5 })];
    expect(estimateMastery(xs)).toEqual(estimateMastery(xs));
    spy.mockRestore();
  });
  it('a correct answer after a wrong one raises mastery', () => {
    const wrong = [ev({ correct: false }), ev({ correct: false }), ev({ correct: false })];
    const recovered = [...wrong, ev({ correct: true }), ev({ correct: true }), ev({ correct: true })];
    expect(estimateMastery(recovered).mastery).toBeGreaterThan(estimateMastery(wrong).mastery);
  });
  it('confidence saturates near 10 attempts', () => {
    const five = Array.from({ length: 5 }, () => ev({ correct: true }));
    const ten = Array.from({ length: 10 }, () => ev({ correct: true }));
    expect(estimateMastery(ten).confidence).toBeGreaterThan(estimateMastery(five).confidence);
    expect(estimateMastery(ten).confidence).toBeCloseTo(1, 1);
  });
  it('reports trend "improving" after a recovery sequence', () => {
    const xs = [
      ev({ correct: false, observedAt: new Date(Date.now() - 5 * 86400000) }),
      ev({ correct: false, observedAt: new Date(Date.now() - 4 * 86400000) }),
      ev({ correct: true, observedAt: new Date(Date.now() - 2 * 86400000) }),
      ev({ correct: true, observedAt: new Date(Date.now() - 1 * 86400000) }),
    ];
    expect(estimateMastery(xs).trend).toBe('improving');
  });
  it('weights hard-correct observations higher', () => {
    const easy = [ev({ correct: true, difficulty: 'foundation' }), ev({ correct: false, difficulty: 'foundation' })];
    const hard = [ev({ correct: true, difficulty: 'challenge' }), ev({ correct: false, difficulty: 'foundation' })];
    expect(estimateMastery(hard).mastery).toBeGreaterThan(estimateMastery(easy).mastery);
  });
  it('returns a zero-mastery snapshot for empty evidence', () => {
    const s = estimateMastery([]);
    expect(s.mastery).toBe(0);
    expect(s.attempts).toBe(0);
    expect(s.confidence).toBe(0);
  });
});
