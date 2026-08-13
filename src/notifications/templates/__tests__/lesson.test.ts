import { describe, expect, it } from 'vitest';
import { LESSON_TEMPLATES } from '@/notifications/templates/lesson';
import type { TemplateVars } from '@/notifications/types';

// Catches unrendered mustaches or any interpolated undefined/NaN.
const LEAK = /(\{\{|undefined|NaN)/;

const FULL_VARS: TemplateVars = {
  lessonName: 'The Normal Curve',
  courseName: 'Probability Distributions'
};

const EMPTY_VARS: TemplateVars = {};

const CASES: Array<[string, TemplateVars]> = [
  ['full vars', FULL_VARS],
  ['empty vars', EMPTY_VARS]
];

describe('LESSON_TEMPLATES', () => {
  const entry = LESSON_TEMPLATES[0];

  it('exposes exactly one ABANDONED_LESSON entry', () => {
    expect(LESSON_TEMPLATES).toHaveLength(1);
    expect(entry.reason).toBe('ABANDONED_LESSON');
    expect(entry.type).toBe('abandoned_lesson');
  });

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

  describe('specificity', () => {
    it('renders the sanctioned "halfway through" line verbatim with full vars', () => {
      const halfway = entry
        .variants.map((v) => v(FULL_VARS))
        .find((o) => /halfway through/.test(o.body));
      expect(halfway?.body).toBe(
        "You were halfway through The Normal Curve. Finish it when you're ready."
      );
    });

    it('renders the sanctioned "still open" line with full vars', () => {
      const open = entry
        .variants.map((v) => v(FULL_VARS))
        .find((o) => /still open/.test(o.body));
      expect(open?.body).toBe('Your lesson on The Normal Curve is still open.');
    });

    it('uses the real lesson name in at least one variant when present', () => {
      const bodies = entry.variants.map((v) => v(FULL_VARS).body);
      expect(bodies.some((b) => b.includes('The Normal Curve'))).toBe(true);
    });

    it('falls back to a non-specific line when lessonName is missing', () => {
      for (const variant of entry.variants) {
        const { body, title } = variant(EMPTY_VARS);
        expect(body).not.toMatch(LEAK);
        expect(title).not.toMatch(LEAK);
        expect(body.toLowerCase()).not.toContain('the normal curve');
        expect(title.toLowerCase()).not.toContain('the normal curve');
      }
    });

    it('never puts bare "your lesson" in a title when a lessonName is available', () => {
      for (const variant of entry.variants) {
        const { title } = variant(FULL_VARS);
        expect(title.toLowerCase()).not.toContain('your lesson');
      }
    });
  });
});
