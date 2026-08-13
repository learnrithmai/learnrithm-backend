/**
 * Tests for re-engagement templates.
 * Renders every variant with full and empty vars; asserts the universal
 * invariants plus the voice guard (no "WE MISS YOU", no "slay"/"fam"/"BOSS",
 * no 3+ exclamation marks).
 */

import { describe, it, expect } from 'vitest';
import { REENGAGEMENT_TEMPLATES } from '@/notifications/templates/reengagement';
import { NotificationReason, NotificationType } from '@/notifications/constants';
import type { TemplateVars } from '@/notifications/types';

const FULL_VARS: TemplateVars = {
  streak: 12,
  longestStreak: 20,
  nextMilestone: 14,
  daysAway: 2,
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

// Voice guard — banned across ALL re-engagement copy.
const BANNED = [/BOSS/i, /slay/i, /\bfam\b/i, /no cap/i, /WE MISS YOU/i];

describe('REENGAGEMENT_TEMPLATES', () => {
  it('has one entry per ladder stage with the right reasons', () => {
    const reasons = REENGAGEMENT_TEMPLATES.map(e => e.reason);
    expect(reasons).toEqual(
      expect.arrayContaining([
        NotificationReason.REENGAGEMENT_UNFINISHED,
        NotificationReason.REENGAGEMENT_HABIT,
        NotificationReason.REENGAGEMENT_FINAL
      ])
    );
    for (const entry of REENGAGEMENT_TEMPLATES) {
      expect(entry.type).toBe(NotificationType.REENGAGEMENT);
      expect(entry.priority).toBeGreaterThanOrEqual(2);
      expect(entry.priority).toBeLessThanOrEqual(4);
      expect(entry.variants.length).toBeGreaterThanOrEqual(3);
    }
  });

  describe.each(REENGAGEMENT_TEMPLATES)('entry $id', entry => {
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

        // Voice guard.
        for (const banned of BANNED) {
          expect(out.body).not.toMatch(banned);
          expect(out.title).not.toMatch(banned);
        }
        // No run of 3+ exclamation marks.
        expect(out.body).not.toMatch(/!{3,}/);
        expect(out.title).not.toMatch(/!{3,}/);
      });
    });
  });

  it('unfinished variant uses courseName when present', () => {
    const entry = REENGAGEMENT_TEMPLATES.find(
      e => e.reason === NotificationReason.REENGAGEMENT_UNFINISHED
    );
    expect(entry).toBeDefined();
    const out = entry!.variants[0]({ courseName: 'Organic Chemistry' });
    expect(out.body).toContain('Organic Chemistry');
  });

  it('unfinished variant uses subject when courseName is absent', () => {
    const entry = REENGAGEMENT_TEMPLATES.find(
      e => e.reason === NotificationReason.REENGAGEMENT_UNFINISHED
    );
    const out = entry!.variants[1]({ subject: 'Calculus' });
    expect(out.body).toContain('Calculus');
  });

  it('unfinished variant still renders with no context vars', () => {
    const entry = REENGAGEMENT_TEMPLATES.find(
      e => e.reason === NotificationReason.REENGAGEMENT_UNFINISHED
    );
    const out = entry!.variants[0]({});
    expect(out.body.length).toBeGreaterThan(0);
    expect(out.body).not.toMatch(/\{\{/);
  });

  it('final variant signals we will quiet down (no guilt)', () => {
    const entry = REENGAGEMENT_TEMPLATES.find(
      e => e.reason === NotificationReason.REENGAGEMENT_FINAL
    );
    expect(entry).toBeDefined();
    const out = entry!.variants[0]({});
    const lower = out.body.toLowerCase();
    expect(
      lower.includes('quiet down') ||
        lower.includes('no more reminders') ||
        lower.includes('last nudge') ||
        lower.includes('step back')
    ).toBe(true);
    expect(lower).not.toContain('we miss you');
  });
});
