/**
 * Every entry × variant is rendered across a matrix of representative vars
 * scenarios that exercise every tier and branch:
 *   - empty (graceful fallback)
 *   - short / 7 / 12 / 30 / 45 / 100 / 120 / 365 streaks (tier boundaries)
 *   - milestone-close (daysAway <= 3) and milestone-far (daysAway > 3)
 * Assertions: non-empty title, non-empty body, body under 160 chars, and no
 * leftover `{{` from an unresolved placeholder.
 */
import { describe, it, expect } from 'vitest';
import { STREAK_TEMPLATES } from '@/notifications/templates/streak';
import { NotificationReason, NotificationType } from '@/notifications/constants';
import type { TemplateVars } from '@/notifications/types';

const scenarios: { name: string; vars: TemplateVars }[] = [
  { name: 'empty', vars: {} },
  { name: 'short-streak', vars: { streak: 3 } },
  { name: 'streak-7', vars: { streak: 7 } },
  { name: 'streak-12', vars: { streak: 12 } },
  { name: 'streak-30', vars: { streak: 30 } },
  { name: 'streak-45', vars: { streak: 45 } },
  { name: 'streak-100', vars: { streak: 100 } },
  { name: 'streak-120', vars: { streak: 120 } },
  { name: 'streak-365', vars: { streak: 365 } },
  { name: 'milestone-close', vars: { streak: 28, nextMilestone: 30, daysAway: 2 } },
  { name: 'milestone-far', vars: { streak: 5, nextMilestone: 30, daysAway: 25 } },
];

const EXPECTED: Record<string, { type: NotificationType; reason: NotificationReason; priority: number }> = {
  'streak.at_risk': { type: NotificationType.STREAK_AT_RISK, reason: NotificationReason.STREAK_AT_RISK, priority: 8 },
  'streak.extended': { type: NotificationType.STREAK_EXTENDED, reason: NotificationReason.STREAK_EXTENDED, priority: 3 },
  'streak.last_chance': { type: NotificationType.STREAK_AT_RISK, reason: NotificationReason.STREAK_LAST_CHANCE, priority: 9 },
  'streak.broken': { type: NotificationType.STREAK_BROKEN, reason: NotificationReason.STREAK_BROKEN, priority: 8 },
  'streak.milestone': { type: NotificationType.STREAK_MILESTONE, reason: NotificationReason.STREAK_MILESTONE, priority: 7 },
};

describe('STREAK_TEMPLATES', () => {
  it('exports the four expected entries with correct contracts', () => {
    expect(STREAK_TEMPLATES).toHaveLength(4);
    for (const entry of STREAK_TEMPLATES) {
      const expected = EXPECTED[entry.id];
      expect(expected, `unknown entry id ${entry.id}`).toBeDefined();
      expect(entry.type).toBe(expected.type);
      expect(entry.reason).toBe(expected.reason);
      expect(entry.priority).toBe(expected.priority);
      expect(entry.variants.length).toBeGreaterThanOrEqual(3);
    }
  });

  for (const entry of STREAK_TEMPLATES) {
    describe(`entry ${entry.id}`, () => {
      entry.variants.forEach((variant, vIdx) => {
        scenarios.forEach((scenario) => {
          it(`variant[${vIdx}] renders for scenario "${scenario.name}"`, () => {
            const out = variant(scenario.vars);
            expect(out.title.length).toBeGreaterThan(0);
            expect(out.body.length).toBeGreaterThan(0);
            expect(out.body.length).toBeLessThan(160);
            expect(out.title).not.toContain('{{');
            expect(out.body).not.toContain('{{');
          });
        });
      });
    });
  }
});
