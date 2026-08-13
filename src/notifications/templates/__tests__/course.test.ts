import { describe, expect, it } from 'vitest';
import {
  COURSE_CONTINUATION_TEMPLATES,
  COURSE_READY_TEMPLATES,
  COURSE_TEMPLATES
} from '@/notifications/templates/course';
import type { TemplateVars } from '@/notifications/types';

// Catches unrendered mustaches or any interpolated undefined/NaN.
const LEAK = /(\{\{|undefined|NaN)/;

const FULL_VARS: TemplateVars = {
  courseName: 'Probability Distributions',
  lessonName: 'The Normal Curve',
  completedLessons: 4,
  totalLessons: 10,
  lessonsLeft: 6
};

const EMPTY_VARS: TemplateVars = {};

const CASES: Array<[string, TemplateVars]> = [
  ['full vars', FULL_VARS],
  ['empty vars', EMPTY_VARS]
];

describe('COURSE_TEMPLATES', () => {
  it('exposes COURSE_CONTINUATION and COURSE_READY entries', () => {
    const reasons = COURSE_TEMPLATES.map((t) => t.reason);
    expect(reasons).toContain('COURSE_CONTINUATION');
    expect(reasons).toContain('COURSE_READY');
  });

  for (const entry of COURSE_TEMPLATES) {
    describe(`${entry.id} (${entry.reason})`, () => {
      it('has at least 3 variants', () => {
        expect(entry.variants.length).toBeGreaterThanOrEqual(3);
      });

      for (const variant of entry.variants) {
        for (const [label, vars] of CASES) {
          it(`renders cleanly with ${label}`, () => {
            const out = variant(vars);
            expect(out.title.trim().length).toBeGreaterThan(0);
            expect(out.body.trim().length).toBeGreaterThan(0);
            expect(out.body.length).toBeLessThan(160);
            expect(out.title).not.toMatch(LEAK);
            expect(out.body).not.toMatch(LEAK);
          });
        }
      }
    });
  }

  describe('COURSE_CONTINUATION specificity', () => {
    const entry = COURSE_CONTINUATION_TEMPLATES[0];

    it('uses the real course name in at least one variant when present', () => {
      const bodies = entry.variants.map((v) => v(FULL_VARS).body);
      expect(bodies.some((b) => b.includes('Probability Distributions'))).toBe(true);
    });

    it('references progress or the stopped lesson name', () => {
      const bodies = entry.variants.map((v) => v(FULL_VARS).body).join('\n');
      expect(bodies).toMatch(/halfway|completed|left|stopped|Normal Curve/i);
    });

    it('renders the sanctioned "halfway through" line verbatim with full vars', () => {
      const halfway = entry
        .variants.map((v) => v(FULL_VARS))
        .find((o) => /halfway through/.test(o.body));
      expect(halfway?.body).toBe(
        "You're halfway through Probability Distributions. Pick it back up today."
      );
    });

    it('spells out small lesson counts ("Six lessons left")', () => {
      const left = entry
        .variants.map((v) => v(FULL_VARS))
        .find((o) => /lessons left/.test(o.body));
      expect(left?.body).toBe(
        'Six lessons left in Probability Distributions. Almost there.'
      );
    });

    it('never says bare "your course" when a courseName is available', () => {
      for (const variant of entry.variants) {
        const { body, title } = variant(FULL_VARS);
        expect(body.toLowerCase()).not.toContain('your course');
        expect(title.toLowerCase()).not.toContain('your course');
      }
    });
  });

  describe('COURSE_READY specificity', () => {
    const entry = COURSE_READY_TEMPLATES[0];

    it('uses the real course name in at least one variant when present', () => {
      const bodies = entry.variants.map((v) => v(FULL_VARS).body);
      expect(bodies.some((b) => b.includes('Probability Distributions'))).toBe(true);
    });

    it('renders the sanctioned ready line with full vars', () => {
      const direct = entry
        .variants.map((v) => v(FULL_VARS))
        .find((o) => /^Your course/.test(o.body));
      expect(direct?.body).toBe(
        'Your course Probability Distributions is ready. Start whenever you are.'
      );
    });

    it('falls back cleanly (no leak, no stale name) when courseName is missing', () => {
      for (const variant of entry.variants) {
        const { body, title } = variant(EMPTY_VARS);
        expect(body).not.toMatch(LEAK);
        expect(title).not.toMatch(LEAK);
        expect(body).not.toContain('Probability Distributions');
      }
    });
  });
});
