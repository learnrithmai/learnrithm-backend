/** The mastery model: learned, remembered, and when to review. */
import { describe, expect, it } from 'vitest';
import { estimate, retentionAfter } from '@/services/developerApi/masteryModel';

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 25, 12);
const right = (daysAgo: number, extra = {}) => ({ score: 1, at: NOW - daysAgo * DAY, choices: 4, ...extra });
const wrong = (daysAgo: number, extra = {}) => ({ score: 0, at: NOW - daysAgo * DAY, choices: 4, ...extra });
const at = (rows: Array<{ score: number; at: number }>, now = NOW) => estimate(rows, now)!;

describe('learned', () => {
  it('does not call one right answer mastery, but three in a row nearly is', () => {
    expect(at([right(0)]).learned).toBeCloseTo(0.553, 2);
    expect(at([right(0), right(0)]).learned).toBeCloseTo(0.84, 2);
    expect(at([right(0), right(0), right(0)]).learned).toBeGreaterThan(0.95);
    expect(at([wrong(0)]).learned).toBeLessThan(0.2);
  });

  it('discounts a lucky guess more when there are fewer options', () => {
    const trueFalse = at([{ score: 1, at: NOW, choices: 2 }]).learned;
    const fourWay = at([{ score: 1, at: NOW, choices: 4 }]).learned;
    const open = at([{ score: 1, at: NOW, choices: null }]).learned;
    expect(trueFalse).toBeLessThan(fourWay);
    expect(fourWay).toBeLessThan(open);
  });

  it('treats one slip after a strong run as a slip, and repeated errors as not knowing', () => {
    const strong = [right(5), right(4), right(3), right(2)];
    expect(at([...strong, wrong(0)]).learned).toBeGreaterThan(0.6);
    expect(at([...strong, wrong(0), wrong(0), wrong(0)]).learned).toBeLessThan(0.5);
  });
});

describe('spacing and retention', () => {
  it('caps mastery until there are correct answers on three separate days', () => {
    const crammed = at([right(0), right(0), right(0), right(0), right(0)]);
    expect(crammed.spacedDays).toBe(1);
    expect(crammed.mastery).toBeLessThanOrEqual(0.6);
    const twoDays = at([right(1), right(1), right(0)]);
    expect(twoDays.spacedDays).toBe(2);
    expect(twoDays.mastery).toBeLessThanOrEqual(0.75);
    const spaced = at([right(8), right(4), right(0)]);
    expect(spaced.spacedDays).toBe(3);
    expect(spaced.mastery).toBeGreaterThan(0.9);
  });

  it('remembers spaced learning longer than crammed learning', () => {
    const crammed = [right(30), right(30), right(30)];
    const spaced = [right(44), right(37), right(30)];
    expect(at(spaced).stabilityDays).toBeGreaterThan(at(crammed).stabilityDays);
    expect(at(spaced).retention).toBeGreaterThan(at(crammed).retention);
    expect(at(crammed).retention).toBeLessThan(0.5);
  });

  it('follows the forgetting curve: 90% at one stability, slower after that', () => {
    expect(retentionAfter(0, 10)).toBe(1);
    expect(retentionAfter(10, 10)).toBeCloseTo(0.9, 3);
    const early = retentionAfter(10, 10) - retentionAfter(20, 10);
    const late = retentionAfter(60, 10) - retentionAfter(70, 10);
    expect(late).toBeLessThan(early);
  });

  it('schedules the review for when retention reaches 90%, later as the memory strengthens', () => {
    const once = at([right(0)]);
    expect(once.nextReviewAt).toBe(NOW + DAY);
    expect(once.reviewDue).toBe(false);
    const built = at([right(20), right(12), right(0)]);
    expect(built.nextReviewAt - NOW).toBeGreaterThan(5 * DAY);
    expect(at([right(3)]).reviewDue).toBe(true);
  });

  it('halves stability on a lapse and never lets same-day repeats strengthen it', () => {
    const built = at([right(20), right(12), right(4)]).stabilityDays;
    expect(at([right(20), right(12), right(4), wrong(0)]).stabilityDays).toBeCloseTo(built / 2, 5);
    expect(at([right(0), right(0), right(0)]).stabilityDays).toBe(1);
  });
});

describe('shape', () => {
  it('is pure, ordered by time, and bounded', () => {
    const rows = [right(0), wrong(9), right(4)];
    const a = at(rows);
    expect(at([...rows].reverse())).toEqual(a);
    expect(a.attempts).toBe(3);
    expect(a.correct).toBe(2);
    for (const v of [a.mastery, a.learned, a.retention, a.confidence]) expect(v >= 0 && v <= 1).toBe(true);
    expect(estimate([], NOW)).toBeNull();
  });

  it('reports a trend and grows confidence with answers and days', () => {
    expect(at([wrong(9), wrong(8), right(3), right(2), right(1), right(0)]).trend).toBe('improving');
    expect(at([right(9), right(8), right(7), wrong(2), wrong(1), wrong(0)]).trend).toBe('declining');
    expect(at([right(0)]).confidence).toBeLessThan(0.3);
    expect(at([right(9), right(6), right(3), right(0), right(0), right(0), right(0), right(0)]).confidence).toBe(1);
  });
});
