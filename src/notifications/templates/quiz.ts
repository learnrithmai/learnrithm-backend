/**
 * notifications/templates/quiz.ts
 *
 * Quiz re-engagement + readiness copy (spec Phase 9E / 9F / 31 / 36).
 *   - ABANDONED_QUIZ : a started-but-not-finished quiz. Surface concrete
 *                      detail (quizName / questionsLeft) when present, else
 *                      fall back to a calm, no-pressure nudge.
 *   - QUIZ_READY     : transactional — a freshly generated quiz is waiting.
 *
 * Tone: specific, never shaming, never pushy. Each variant uses a TemplateVars
 * field only when it is actually present and degrades gracefully otherwise
 * (no invented data, no leftover placeholders).
 */
import { NotificationReason, NotificationType } from '@/notifications/constants';
import type {
  NotificationTemplateEntry,
  TemplateVars,
} from '@/notifications/types';

export const QUIZ_TEMPLATES: NotificationTemplateEntry[] = [
  // ─── Abandoned quiz ──────────────────────────────────────────────────────
  {
    id: 'quiz.abandoned',
    type: NotificationType.ABANDONED_QUIZ,
    reason: NotificationReason.ABANDONED_QUIZ,
    priority: 5,
    variants: [
      // default — uses the quiz name when we have it, else a clean no-pressure line
      (vars: TemplateVars) => {
        const { quizName } = vars;
        if (quizName) {
          return {
            title: `Pick up your quiz`,
            body: `You've already started ${quizName}. See how you score.`,
          };
        }
        return {
          title: `Your quiz is unfinished`,
          body: `Your quiz is unfinished. Want to finish it?`,
        };
      },

      // quizName-led — names the quiz they already started
      (vars: TemplateVars) => {
        const { quizName } = vars;
        if (quizName) {
          return {
            title: `Pick up your quiz`,
            body: `You've already started ${quizName}. See how you score.`,
          };
        }
        return {
          title: `Pick up your quiz`,
          body: `You've already started this quiz. See how you score.`,
        };
      },

      // questionsLeft + quizName — most specific; falls through cleanly
      (vars: TemplateVars) => {
        const { questionsLeft, quizName } = vars;
        if (
          typeof questionsLeft === 'number' &&
          questionsLeft > 0 &&
          quizName
        ) {
          return {
            title: `Almost there`,
            body: `You have ${questionsLeft} question${questionsLeft === 1 ? '' : 's'} left in ${quizName}.`,
          };
        }
        if (typeof questionsLeft === 'number' && questionsLeft > 0) {
          return {
            title: `Almost there`,
            body: `You have ${questionsLeft} question${questionsLeft === 1 ? '' : 's'} left in your quiz.`,
          };
        }
        if (quizName) {
          return {
            title: `Pick up your quiz`,
            body: `You've already started ${quizName}. See how you score.`,
          };
        }
        return {
          title: `Your quiz is unfinished`,
          body: `Your quiz is unfinished. Want to finish it?`,
        };
      },

      // forward-looking — resume framing, no pressure
      (vars: TemplateVars) => {
        const { quizName } = vars;
        if (quizName) {
          return {
            title: `Resume your quiz`,
            body: `Jump back into ${quizName} whenever you're ready.`,
          };
        }
        return {
          title: `Resume your quiz`,
          body: `Jump back in whenever you're ready. Your progress is saved.`,
        };
      },
    ],
  },

  // ─── Quiz ready (transactional) ─────────────────────────────────────────
  {
    id: 'quiz.ready',
    type: NotificationType.QUIZ_READY,
    reason: NotificationReason.QUIZ_READY,
    priority: 5,
    variants: [
      // direct — minimal, no vars
      () => ({
        title: `Your quiz is ready`,
        body: `Your next quiz is ready. Take it when you're set.`,
      }),

      // quizName-led
      (vars: TemplateVars) => {
        const { quizName } = vars;
        if (quizName) {
          return {
            title: `Quiz ready`,
            body: `${quizName} is ready. See how you do.`,
          };
        }
        return {
          title: `Quiz ready`,
          body: `Your quiz is ready. See how you do.`,
        };
      },

      // subject-led — context-first
      (vars: TemplateVars) => {
        const { subject, quizName } = vars;
        if (subject && quizName) {
          return {
            title: `Quiz ready`,
            body: `Your ${subject} quiz, ${quizName}, is ready.`,
          };
        }
        if (subject) {
          return {
            title: `Quiz ready`,
            body: `Your ${subject} quiz is ready. Take it when you're set.`,
          };
        }
        return {
          title: `Quiz ready`,
          body: `Your next quiz is ready. Take it when you're set.`,
        };
      },
    ],
  },
];
