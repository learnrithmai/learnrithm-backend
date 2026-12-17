/**
 * Duolingo-style streak copy: per-user daily rotation never repeats on
 * consecutive days, at-risk copy escalates with streak length, ≤1 emoji.
 */
import { describe, it, expect } from 'vitest';
import { pickVariant, rotationIndex } from '@/notifications/templates/select';
import { STREAK_TEMPLATES } from '@/notifications/templates/streak';
import { NotificationReason } from '@/notifications/constants';

const entry = (reason: NotificationReason) => STREAK_TEMPLATES.find((e) => e.reason === reason)!;
const EMOJI = /\p{Extended_Pictographic}/gu;

function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

describe('rotationIndex', () => {
  it('never picks the same variant two days in a row', () => {
    for (const user of ['u1', 'u2', '507f1f77bcf86cd799439011', 'abc']) {
      for (const n of [2, 3, 4, 5]) {
        let prev = -1;
        for (let i = 0; i < 400; i++) {
          const idx = rotationIndex(user, addDays('2026-01-01', i), n);
          expect(idx).toBeGreaterThanOrEqual(0);
          expect(idx).toBeLessThan(n);
          expect(idx).not.toBe(prev);
          prev = idx;
        }
      }
    }
  });

  it('is deterministic per user + date and differs across users', () => {
    expect(rotationIndex('u1', '2026-08-12', 4)).toBe(rotationIndex('u1', '2026-08-12', 4));
    const starts = new Set(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((u) => rotationIndex(u, '2026-08-12', 4)));
    expect(starts.size).toBeGreaterThan(1);
  });

  it('pickVariant with a rotation seed yields different text on consecutive days', () => {
    const e = entry(NotificationReason.STREAK_AT_RISK);
    const a = pickVariant(e, [], { streak: 12 }, { userId: 'u1', localDate: '2026-08-12' });
    const b = pickVariant(e, [], { streak: 12 }, { userId: 'u1', localDate: '2026-08-13' });
    expect(a.templateId).not.toBe(b.templateId);
    expect(`${a.rendered.title}|${a.rendered.body}`).not.toBe(`${b.rendered.title}|${b.rendered.body}`);
  });
});

describe('streak copy', () => {
  it('at-risk escalates with streak length', () => {
    const v0 = entry(NotificationReason.STREAK_AT_RISK).variants[0];
    expect(v0({ streak: 12 }).title).toBe('Your 12-day streak ends at midnight');
    expect(v0({ streak: 2 }).title).not.toMatch(/midnight/);
    expect(v0({ streak: 30 }).body).toMatch(/all 30 days/);
    expect(v0({ streak: 120 }).title).toMatch(/120 days/);
  });

  it('every streak variant: short, ≤1 emoji, no guilt-tripping', () => {
    for (const e of STREAK_TEMPLATES) {
      for (const v of e.variants) {
        for (const streak of [undefined, 1, 2, 5, 12, 30, 75, 365]) {
          const out = v({ streak, nextMilestone: 14, daysAway: 2 });
          const text = `${out.title} ${out.body}`;
          expect(out.title.length).toBeLessThanOrEqual(50);
          expect(out.body.length).toBeLessThan(120);
          expect((text.match(EMOJI) ?? []).length).toBeLessThanOrEqual(1);
          expect(text).not.toMatch(/disappoint|ashamed|lazy|!!/i);
        }
      }
    }
  });

  it('has a last-call entry and a "streak saved" extended entry', () => {
    expect(entry(NotificationReason.STREAK_LAST_CHANCE).variants.length).toBeGreaterThanOrEqual(3);
    expect(entry(NotificationReason.STREAK_EXTENDED).variants[0]({ streak: 8 }).title).toMatch(/Streak saved/);
  });
});
