/**
 * Tests for subscription templates.
 * Renders every variant with full and empty vars; asserts the universal
 * invariants plus the voice guard (no "BOSS", "slay", "fam", "no cap",
 * "WE MISS YOU", no 3+ exclamation marks) — this is the module that replaces
 * the previous Gen-Z all-caps copy.
 */

import { describe, it, expect } from 'vitest';
import { SUBSCRIPTION_TEMPLATES } from '@/notifications/templates/subscription';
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

// Voice guard — banned across ALL subscription copy.
const BANNED = [/BOSS/i, /slay/i, /\bfam\b/i, /no cap/i, /WE MISS YOU/i];

describe('SUBSCRIPTION_TEMPLATES', () => {
  it('has one entry per required reason', () => {
    const reasons = SUBSCRIPTION_TEMPLATES.map(e => e.reason);
    expect(reasons).toEqual(
      expect.arrayContaining([
        NotificationReason.WELCOME_PRO,
        NotificationReason.SUBSCRIPTION_EXPIRING,
        NotificationReason.SUBSCRIPTION_EXPIRED,
        NotificationReason.SUBSCRIPTION_BILLING,
        NotificationReason.SUBSCRIPTION_CANCELLED
      ])
    );
    for (const entry of SUBSCRIPTION_TEMPLATES) {
      expect(entry.variants.length).toBeGreaterThanOrEqual(3);
    }
  });

  it('routes WELCOME_PRO to its own type, everything else to SUBSCRIPTION', () => {
    for (const entry of SUBSCRIPTION_TEMPLATES) {
      if (entry.reason === NotificationReason.WELCOME_PRO) {
        expect(entry.type).toBe(NotificationType.WELCOME_PRO);
      } else {
        expect(entry.type).toBe(NotificationType.SUBSCRIPTION);
      }
    }
  });

  describe.each(SUBSCRIPTION_TEMPLATES)('entry $id', entry => {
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
        // No ALL-CAPS words (≥4 letters) — Gen-Z tell. Allow digits/punct only titles.
        expect(out.body).not.toMatch(/\b[A-Z]{4,}\b/);
        expect(out.title).not.toMatch(/\b[A-Z]{4,}\b/);
      });
    });
  });

  it('welcome copy is calm (no hype tokens)', () => {
    const welcome = SUBSCRIPTION_TEMPLATES.find(
      e => e.reason === NotificationReason.WELCOME_PRO
    );
    expect(welcome).toBeDefined();
    for (const variant of welcome!.variants) {
      const out = variant({});
      const lower = out.body.toLowerCase();
      expect(lower).not.toContain('boss move');
      expect(lower).not.toContain('slay');
      expect(lower).not.toContain('fam');
      expect(lower).not.toContain('pro level');
    }
  });

  it('billing copy names the payment issue honestly', () => {
    const billing = SUBSCRIPTION_TEMPLATES.find(
      e => e.reason === NotificationReason.SUBSCRIPTION_BILLING
    );
    expect(billing).toBeDefined();
    for (const variant of billing!.variants) {
      const out = variant({});
      const lower = out.body.toLowerCase();
      expect(lower.includes('payment') || lower.includes('payment issue')).toBe(true);
      // No fabricated discount hype.
      expect(lower).not.toContain('50% off');
    }
  });

  it('cancelled copy promises continued access through the period', () => {
    const cancelled = SUBSCRIPTION_TEMPLATES.find(
      e => e.reason === NotificationReason.SUBSCRIPTION_CANCELLED
    );
    expect(cancelled).toBeDefined();
    for (const variant of cancelled!.variants) {
      const out = variant({});
      const lower = out.body.toLowerCase();
      expect(
        lower.includes('until') || lower.includes('continues') || lower.includes('remains') || lower.includes('stays')
      ).toBe(true);
    }
  });
});
