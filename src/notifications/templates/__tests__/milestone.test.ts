/**
 * Tests for milestone streak templates.
 * Renders every variant with full and empty vars; asserts the universal
 * invariants (non-empty, <160 body, no leftover `{{`) and adds tier-specific
 * spot checks so the streak-scaled copy is actually exercised at each tier.
 */

import { describe, it, expect } from 'vitest';
import { MILESTONE_TEMPLATES } from '@/notifications/templates/milestone';
import { NotificationReason, NotificationType } from '@/notifications/constants';
import type { TemplateVars } from '@/notifications/types';

const FULL_VARS: TemplateVars = {
  streak: 365,
  longestStreak: 400,
  nextMilestone: 500,
  daysAway: 135,
  courseName: 'Intro to Calculus',
  lessonName: 'Limits and Continuity',
  quizName: 'Derivatives Quiz',
  subject: 'Calculus',
  score: 92,
  previousScore: 78,
  scoreDelta: 14,
  completedLessons: 12,
  totalLessons: 20,
  lessonsLeft: 8,
  questionsLeft: 3,
  xpEarned: 150,
  newLevel: 5,
  daysInactive: 5,
  preferredHour: 19
};

const EMPTY_VARS: TemplateVars = {};

const CASES: Array<{ name: string; vars: TemplateVars }> = [
  { name: 'full vars', vars: FULL_VARS },
  { name: 'empty vars', vars: EMPTY_VARS }
];

// Every streak tier the tier-scaled copy must handle cleanly.
const TIER_STREAKS = [3, 7, 14, 21, 30, 50, 75, 100, 150, 365, 500, 1000];

describe('MILESTONE_TEMPLATES', () => {
  it('exports exactly one entry with the right reason/type', () => {
    expect(MILESTONE_TEMPLATES).toHaveLength(1);
    const entry = MILESTONE_TEMPLATES[0];
    expect(entry.reason).toBe(NotificationReason.STREAK_MILESTONE);
    expect(entry.type).toBe(NotificationType.STREAK_MILESTONE);
    expect(entry.priority).toBeGreaterThanOrEqual(6);
    expect(entry.priority).toBeLessThanOrEqual(8);
    expect(entry.variants.length).toBeGreaterThanOrEqual(3);
  });

  describe.each(MILESTONE_TEMPLATES)('entry $id', entry => {
    it('has a stable id and ≥3 variants', () => {
      expect(typeof entry.id).toBe('string');
      expect(entry.id.length).toBeGreaterThan(0);
      expect(entry.variants.length).toBeGreaterThanOrEqual(3);
    });

    describe.each(entry.variants)('variant #$#', variant => {
      it.each(CASES)('renders with $name', ({ vars }) => {
        const out = variant(vars);
        expect(out.title.length).toBeGreaterThan(0);
        expect(out.body.length).toBeGreaterThan(0);
        expect(out.body.length).toBeLessThan(160);
        expect(out.body).not.toMatch(/\{\{/);
        expect(out.title).not.toMatch(/\{\{/);
      });
    });

    // Exercise every tier so the tier-scaled copy paths are covered.
    it.each(TIER_STREAKS)('renders cleanly at streak=%i', streak => {
      for (const variant of entry.variants) {
        const out = variant({ ...FULL_VARS, streak });
        expect(out.body.length).toBeGreaterThan(0);
        expect(out.body.length).toBeLessThan(160);
        expect(out.body).not.toMatch(/\{\{/);
      }
    });
  });

  it('produces year-tier copy for a 365-day streak', () => {
    const entry = MILESTONE_TEMPLATES[0];
    const recognition = entry.variants[0]({ streak: 365 });
    expect(recognition.body).toContain('One full year');
  });

  it('produces distinct copy across tiers for the recognition variant', () => {
    const entry = MILESTONE_TEMPLATES[0];
    const recognize = entry.variants[0];
    const small = recognize({ streak: 3 }).body;
    const medium = recognize({ streak: 14 }).body;
    const large = recognize({ streak: 50 }).body;
    const year = recognize({ streak: 365 }).body;
    expect(new Set([small, medium, large, year]).size).toBe(4);
  });

  it('uses nextMilestone + daysAway when present on the forward-look variant', () => {
    const forward = MILESTONE_TEMPLATES[0].variants[1];
    const out = forward({ streak: 340, nextMilestone: 365, daysAway: 25 });
    expect(out.body).toContain('25');
    expect(out.body).toContain('365');
  });
});
