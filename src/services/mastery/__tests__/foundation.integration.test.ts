import { describe, expect, it } from 'vitest';
import { estimateMastery } from '@/services/mastery/masteryEstimator';

describe('Foundation loop — evidence → mastery (pure estimator)', () => {
  it('a student who repeatedly fails stays weak; recovery raises mastery', () => {
    const failing = [
      { correct: false, observedAt: new Date(Date.now() - 6 * 86400000) },
      { correct: false, observedAt: new Date(Date.now() - 5 * 86400000) },
      { correct: false, observedAt: new Date(Date.now() - 4 * 86400000) },
    ];
    const weak = estimateMastery(failing);
    expect(weak.mastery).toBeLessThan(0.5);
    expect(weak.trend).not.toBe('improving');

    const recovered = estimateMastery([
      ...failing,
      { correct: true, observedAt: new Date(Date.now() - 2 * 86400000) },
      { correct: true, observedAt: new Date(Date.now() - 1 * 86400000) },
      { correct: true, observedAt: new Date() },
    ]);
    expect(recovered.mastery).toBeGreaterThan(weak.mastery);
    expect(recovered.trend).toBe('improving');
  });

  it('aggregate (score) and per-question (correct) evidence compose on the same scale', () => {
    const perQuestion = estimateMastery([{ correct: true }, { correct: true }, { correct: false }]);
    const aggregate = estimateMastery([{ score: 2 / 3, weight: 3 }]);
    expect(Math.abs(perQuestion.mastery - aggregate.mastery)).toBeLessThan(0.15);
  });
});
