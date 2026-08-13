/**
 * Every entry × variant is rendered across a matrix of representative vars
 * scenarios that exercise each branch (missing data, partial, full):
 *   - empty (graceful fallback)
 *   - score only
 *   - previousScore + score
 *   - score + scoreDelta
 *   - previousScore + score + scoreDelta (full)
 *   - score + subject
 *   - score + quizName
 * Assertions: non-empty title, non-empty body, body under 160 chars, and no
 * leftover `{{` from an unresolved placeholder. Additionally: NO low-score
 * variant contains "fail", "bad", "poorly done", or "stupid" (shaming guard).
 */
import { describe, it, expect } from 'vitest';
import { QUIZ_PERFORMANCE_TEMPLATES } from '@/notifications/templates/quizPerformance';
import {
  NotificationReason,
  NotificationType,
} from '@/notifications/constants';
import type { TemplateVars } from '@/notifications/types';

const scenarios: { name: string; vars: TemplateVars }[] = [
  { name: 'empty', vars: {} },
  { name: 'score-only', vars: { score: 92 } },
  { name: 'low-score-only', vars: { score: 35 } },
  { name: 'prev+score', vars: { previousScore: 64, score: 81 } },
  { name: 'score+delta', vars: { score: 78, scoreDelta: 17 } },
  { name: 'full', vars: { previousScore: 55, score: 81, scoreDelta: 26 } },
  { name: 'score+subject', vars: { score: 42, subject: 'Biology' } },
  { name: 'score+quizName', vars: { score: 88, quizName: 'Cell Structure' } },
];

const EXPECTED: Record<
  string,
  { type: NotificationType; reason: NotificationReason; priority: number }
> = {
  'quiz_performance.high_score': {
    type: NotificationType.QUIZ_PERFORMANCE,
    reason: NotificationReason.QUIZ_HIGH_SCORE,
    priority: 4,
  },
  'quiz_performance.improved': {
    type: NotificationType.QUIZ_PERFORMANCE,
    reason: NotificationReason.QUIZ_IMPROVED,
    priority: 4,
  },
  'quiz_performance.low_score': {
    type: NotificationType.QUIZ_PERFORMANCE,
    reason: NotificationReason.QUIZ_LOW_SCORE,
    priority: 3,
  },
};

const SHAMING_WORDS = ['fail', 'bad', 'poorly done', 'stupid'];

describe('QUIZ_PERFORMANCE_TEMPLATES', () => {
  it('exports the three expected entries with correct contracts', () => {
    expect(QUIZ_PERFORMANCE_TEMPLATES).toHaveLength(3);
    for (const entry of QUIZ_PERFORMANCE_TEMPLATES) {
      const expected = EXPECTED[entry.id];
      expect(expected, `unknown entry id ${entry.id}`).toBeDefined();
      expect(entry.type).toBe(expected.type);
      expect(entry.reason).toBe(expected.reason);
      expect(entry.priority).toBe(expected.priority);
      expect(entry.variants.length).toBeGreaterThanOrEqual(3);
    }
  });

  for (const entry of QUIZ_PERFORMANCE_TEMPLATES) {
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

  // Shaming guard: low-score copy must NEVER contain shame words.
  describe('shaming guard (QUIZ_LOW_SCORE)', () => {
    const lowEntry = QUIZ_PERFORMANCE_TEMPLATES.find(
      (e) => e.reason === NotificationReason.QUIZ_LOW_SCORE
    );
    expect(lowEntry, 'QUIZ_LOW_SCORE entry missing').toBeDefined();
    for (const [idx, variant] of lowEntry!.variants.entries()) {
      it(`low-score variant[${idx}] contains no shaming language`, () => {
        // Render with the most data-rich low-score scenario.
        const out = variant({
          score: 30,
          subject: 'Biology',
          quizName: 'Cell Structure',
        });
        const text = `${out.title} ${out.body}`.toLowerCase();
        for (const word of SHAMING_WORDS) {
          expect(text, `shaming word "${word}" in: ${text}`).not.toContain(word);
        }
      });
    }
  });
});
