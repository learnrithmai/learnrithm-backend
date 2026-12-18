/**
 * Variants must always render sane copy regardless of which TemplateVars are
 * supplied. We exercise every entry × variant across a matrix of
 * representative vars scenarios (including the empty set, which checks the
 * graceful-fallback path) and assert the push-message invariants:
 * non-empty title, non-empty body (except the empty set, which must render
 * nothing rather than a generic nudge), body under 160 chars, no leftover `{{`.
 */
import { describe, it, expect } from 'vitest';
import { DAILY_TEMPLATES } from '@/notifications/templates/daily';
import { NotificationReason, NotificationType } from '@/notifications/constants';
import type { TemplateVars } from '@/notifications/types';

const scenarios: { name: string; vars: TemplateVars }[] = [
  { name: 'empty', vars: {} },
  { name: 'with-streak', vars: { streak: 12 } },
  { name: 'milestone-close', vars: { streak: 4, nextMilestone: 7, daysAway: 3 } },
  { name: 'milestone-far', vars: { streak: 4, nextMilestone: 30, daysAway: 26 } },
  { name: 'with-course', vars: { courseName: 'Organic Chemistry' } },
  { name: 'with-hour', vars: { preferredHour: 19 } },
  { name: 'full', vars: { streak: 12, nextMilestone: 14, daysAway: 2, courseName: 'Calculus', preferredHour: 7 } },
];

describe('DAILY_TEMPLATES', () => {
  it('exports exactly one entry with the correct contract', () => {
    expect(DAILY_TEMPLATES).toHaveLength(1);
    const entry = DAILY_TEMPLATES[0];
    expect(entry.id).toBe('daily.learning');
    expect(entry.type).toBe(NotificationType.DAILY_LEARNING);
    expect(entry.reason).toBe(NotificationReason.DAILY_LEARNING_HABIT);
    expect(entry.priority).toBe(4);
    expect(entry.variants.length).toBeGreaterThanOrEqual(3);
  });

  for (const entry of DAILY_TEMPLATES) {
    describe(`entry ${entry.id}`, () => {
      entry.variants.forEach((variant, vIdx) => {
        scenarios.forEach((scenario) => {
          it(`variant[${vIdx}] renders for scenario "${scenario.name}"`, () => {
            const out = variant(scenario.vars);
            if (scenario.name === 'empty') {
              // No real data → no copy (the engine drops empty-title candidates).
              expect(out).toEqual({ title: '', body: '' });
              return;
            }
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
