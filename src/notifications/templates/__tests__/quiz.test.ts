/**
 * Every entry × variant is rendered across a matrix of representative vars
 * scenarios that exercise each branch (missing data, partial, full):
 *   - empty (graceful fallback)
 *   - quizName only
 *   - questionsLeft only
 *   - quizName + questionsLeft (most specific)
 *   - subject + quizName
 * Assertions: non-empty title, non-empty body, body under 160 chars, and no
 * leftover `{{` from an unresolved placeholder.
 */
import { describe, it, expect } from 'vitest';
import { QUIZ_TEMPLATES } from '@/notifications/templates/quiz';
import { NotificationReason, NotificationType } from '@/notifications/constants';
import type { TemplateVars } from '@/notifications/types';

const scenarios: { name: string; vars: TemplateVars }[] = [
  { name: 'empty', vars: {} },
  { name: 'quizName-only', vars: { quizName: 'Cell Structure' } },
  { name: 'questionsLeft-only', vars: { questionsLeft: 4 } },
  { name: 'single-question-left', vars: { questionsLeft: 1, quizName: 'Cell Structure' } },
  { name: 'quizName+questionsLeft', vars: { quizName: 'Cell Structure', questionsLeft: 12 } },
  { name: 'subject+quizName', vars: { subject: 'Biology', quizName: 'Cell Structure' } },
  { name: 'subject-only', vars: { subject: 'Biology' } },
];

const EXPECTED: Record<
  string,
  { type: NotificationType; reason: NotificationReason; priority: number }
> = {
  'quiz.abandoned': {
    type: NotificationType.ABANDONED_QUIZ,
    reason: NotificationReason.ABANDONED_QUIZ,
    priority: 5,
  },
  'quiz.ready': {
    type: NotificationType.QUIZ_READY,
    reason: NotificationReason.QUIZ_READY,
    priority: 5,
  },
  'quiz.participant': {
    type: NotificationType.QUIZ_PARTICIPANT,
    reason: NotificationReason.QUIZ_PARTICIPANT_SUBMITTED,
    priority: 6,
  },
};

describe('QUIZ_TEMPLATES', () => {
  it('exports the three expected entries with correct contracts', () => {
    expect(QUIZ_TEMPLATES).toHaveLength(3);
    for (const entry of QUIZ_TEMPLATES) {
      const expected = EXPECTED[entry.id];
      expect(expected, `unknown entry id ${entry.id}`).toBeDefined();
      expect(entry.type).toBe(expected.type);
      expect(entry.reason).toBe(expected.reason);
      expect(entry.priority).toBe(expected.priority);
      expect(entry.variants.length).toBeGreaterThanOrEqual(3);
    }
  });

  for (const entry of QUIZ_TEMPLATES) {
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
