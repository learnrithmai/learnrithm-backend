import { describe, it, expect } from 'vitest';
import { advanceDayStreak } from '@/utils/streakEngine';

const now = new Date('2026-08-12T10:00:00Z');

describe('advanceDayStreak', () => {
  it('first activity ever starts the streak', () => {
    expect(advanceDayStreak({ prevStreak: 0, prevMaxStreak: 0, lastActive: null, now })).toMatchObject({ newStreak: 1, extended: true });
  });

  it('same day: no change once the streak is running', () => {
    const lastActive = new Date('2026-08-12T01:00:00Z');
    expect(advanceDayStreak({ prevStreak: 3, prevMaxStreak: 5, lastActive, now })).toMatchObject({
      newStreak: 3,
      newMaxStreak: 5,
      newLastActive: lastActive,
      extended: false,
      broke: false
    });
  });

  it('same day with a streak of 0 starts it: active today can never mean 0', () => {
    // how the quiz-save paths seed a new progress row
    const startOfToday = new Date('2026-08-12T00:00:00Z');
    const r = advanceDayStreak({ prevStreak: 0, prevMaxStreak: 0, lastActive: startOfToday, now });
    expect(r).toMatchObject({ newStreak: 1, newMaxStreak: 1, newLastActive: now, previousStreak: 0, extended: true, broke: false, freezesConsumed: 0 });
    // and it is still idempotent afterwards
    expect(advanceDayStreak({ prevStreak: r.newStreak, prevMaxStreak: r.newMaxStreak, lastActive: r.newLastActive, now })).toMatchObject({ newStreak: 1, extended: false });
    // an old best is kept
    expect(advanceDayStreak({ prevStreak: 0, prevMaxStreak: 9, lastActive: startOfToday, now }).newMaxStreak).toBe(9);
  });

  it('respects the local day', () => {
    const lastActive = new Date('2026-08-11T21:30:00Z'); // 22:30 on the 11th in Lagos
    const later = new Date('2026-08-11T23:30:00Z'); // 00:30 on the 12th in Lagos
    expect(advanceDayStreak({ prevStreak: 2, prevMaxStreak: 2, lastActive, now: later, timezone: 'Africa/Lagos' })).toMatchObject({ newStreak: 3, extended: true });
    expect(advanceDayStreak({ prevStreak: 2, prevMaxStreak: 2, lastActive, now: later, timezone: 'UTC' })).toMatchObject({ newStreak: 2, extended: false });
  });

  it('yesterday extends; a missed day breaks to 1 unless a freeze covers it', () => {
    expect(advanceDayStreak({ prevStreak: 4, prevMaxStreak: 4, lastActive: new Date('2026-08-11T10:00:00Z'), now })).toMatchObject({ newStreak: 5, extended: true });
    expect(advanceDayStreak({ prevStreak: 4, prevMaxStreak: 4, lastActive: new Date('2026-08-10T10:00:00Z'), now })).toMatchObject({ newStreak: 1, broke: true });
    expect(advanceDayStreak({ prevStreak: 4, prevMaxStreak: 4, lastActive: new Date('2026-08-10T10:00:00Z'), now, freezeCount: 1 })).toMatchObject({
      newStreak: 4,
      freezePreserved: true,
      freezesConsumed: 1
    });
  });
});
