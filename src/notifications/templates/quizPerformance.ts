/**
 * notifications/templates/quizPerformance.ts
 *
 * Post-quiz feedback copy (spec Phase 9F / 31 / 36). One notification type,
 * three reasons that branch on outcome:
 *   - QUIZ_HIGH_SCORE : recognition, never gloating. Lead with the score.
 *   - QUIZ_IMPROVED   : highlight measured progress, in real numbers.
 *   - QUIZ_LOW_SCORE  : NEVER shaming. Offer a concrete, optimistic next
 *                       step (a review, another try). The student is not the
 *                       score.
 *
 * Voice rules honored: specific, real data (score / previousScore / scoreDelta
 * / subject / quizName), ≤1 emoji, no shame. Each variant uses a TemplateVars
 * field only when present and degrades gracefully otherwise.
 */
import { NotificationReason, NotificationType } from '@/notifications/constants';
import type {
  NotificationTemplateEntry,
  TemplateVars,
} from '@/notifications/types';

export const QUIZ_PERFORMANCE_TEMPLATES: NotificationTemplateEntry[] = [
  // ─── High score ──────────────────────────────────────────────────────────
  {
    id: 'quiz_performance.high_score',
    type: NotificationType.QUIZ_PERFORMANCE,
    reason: NotificationReason.QUIZ_HIGH_SCORE,
    priority: 4,
    variants: [
      // score-first recognition
      (vars: TemplateVars) => {
        const { score } = vars;
        if (typeof score === 'number') {
          return {
            title: `Strong result`,
            body: `Nice work. You just scored ${score}%.`,
          };
        }
        return {
          title: `Strong result`,
          body: `Nice work on that quiz. That's a strong result.`,
        };
      },

      // forward-looking — invites the next one
      (vars: TemplateVars) => {
        const { score } = vars;
        if (typeof score === 'number') {
          return {
            title: `Well done`,
            body: `${score}%. That's a strong result. Ready for the next one?`,
          };
        }
        return {
          title: `Well done`,
          body: `That's a strong result. Ready for the next one?`,
        };
      },

      // quizName-anchored
      (vars: TemplateVars) => {
        const { score, quizName } = vars;
        if (typeof score === 'number' && quizName) {
          return {
            title: `Nice work`,
            body: `Strong result on ${quizName}: ${score}%.`,
          };
        }
        if (typeof score === 'number') {
          return {
            title: `Nice work`,
            body: `Nice work. You just scored ${score}%.`,
          };
        }
        return {
          title: `Nice work`,
          body: `Nice work on that quiz.`,
        };
      },
    ],
  },

  // ─── Improved ────────────────────────────────────────────────────────────
  {
    id: 'quiz_performance.improved',
    type: NotificationType.QUIZ_PERFORMANCE,
    reason: NotificationReason.QUIZ_IMPROVED,
    priority: 4,
    variants: [
      // before → after
      (vars: TemplateVars) => {
        const { previousScore, score } = vars;
        if (
          typeof previousScore === 'number' &&
          typeof score === 'number'
        ) {
          return {
            title: `You're improving`,
            body: `Your score went from ${previousScore}% to ${score}%. Keep going.`,
          };
        }
        if (typeof score === 'number') {
          return {
            title: `You're improving`,
            body: `You scored ${score}% this time. Keep going.`,
          };
        }
        return {
          title: `You're improving`,
          body: `You improved on your last quiz. Keep going.`,
        };
      },

      // delta-led
      (vars: TemplateVars) => {
        const { scoreDelta } = vars;
        if (typeof scoreDelta === 'number' && scoreDelta > 0) {
          return {
            title: `Real progress`,
            body: `Up ${scoreDelta} points from last time. That's real progress.`,
          };
        }
        return {
          title: `Real progress`,
          body: `You moved up from last time. That's real progress.`,
        };
      },

      // combined — score, delta, and forward pull
      (vars: TemplateVars) => {
        const { score, scoreDelta } = vars;
        if (typeof score === 'number' && typeof scoreDelta === 'number' && scoreDelta > 0) {
          return {
            title: `Climbing`,
            body: `${score}% — up ${scoreDelta} points. The work is showing.`,
          };
        }
        if (typeof score === 'number') {
          return {
            title: `Climbing`,
            body: `${score}%, and trending up. Keep at it.`,
          };
        }
        return {
          title: `Climbing`,
          body: `You're trending up. Keep at it.`,
        };
      },
    ],
  },

  // ─── Low score (NEVER shaming — offer a constructive next step) ─────────
  {
    id: 'quiz_performance.low_score',
    type: NotificationType.QUIZ_PERFORMANCE,
    reason: NotificationReason.QUIZ_LOW_SCORE,
    priority: 3,
    variants: [
      // topic-led — frames the topic, not the student, as the challenge
      () => ({
        title: `Worth another look`,
        body: `That topic looks tricky. A short review could help.`,
      }),

      // subject + retry invitation
      (vars: TemplateVars) => {
        const { subject } = vars;
        if (subject) {
          return {
            title: `Try again when you're ready`,
            body: `You missed a few questions on ${subject}. Want another try?`,
          };
        }
        return {
          title: `Try again when you're ready`,
          body: `You missed a few questions on this topic. Want another try?`,
        };
      },

      // quizName-led review nudge
      (vars: TemplateVars) => {
        const { quizName } = vars;
        if (quizName) {
          return {
            title: `Quick review`,
            body: `${quizName} is worth another look. A short review could help.`,
          };
        }
        return {
          title: `Quick review`,
          body: `A short review and you'll be set for next time.`,
        };
      },
    ],
  },
];
