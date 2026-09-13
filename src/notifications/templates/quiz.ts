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


  // ─── Group-quiz participant report (transactional) ─────────────────────────
  // Sent to the quiz OWNER when a participant submits: who took it + score.
  {
    id: 'quiz.participant',
    type: NotificationType.QUIZ_PARTICIPANT,
    reason: NotificationReason.QUIZ_PARTICIPANT_SUBMITTED,
    priority: 6,
    variants: [
      // full detail
      (vars: TemplateVars) => {
        const { participantName, score, total, quizName } = vars;
        if (participantName && score !== undefined && total !== undefined) {
          const quiz = quizName ? ` on "${quizName}"` : ' on your quiz';
          return {
            title: `${participantName} took your quiz`,
            body: `${participantName} scored ${score}/${total}${quiz}. Tap to see the leaderboard.`,
          };
        }
        return {
          title: `New quiz result`,
          body: `Someone just completed your quiz. Tap to see how they did.`,
        };
      },

      // name-led
      (vars: TemplateVars) => {
        const { participantName, score, total } = vars;
        if (participantName && score !== undefined && total !== undefined) {
          return {
            title: `Quiz update`,
            body: `${participantName} just finished — ${score}/${total}. See the leaderboard.`,
          };
        }
        return {
          title: `Quiz update`,
          body: `A participant just finished your quiz.`,
        };
      },

      // score-first
      (vars: TemplateVars) => {
        const { participantName, score, total, quizName } = vars;
        if (score !== undefined && total !== undefined) {
          const who = participantName ? `${participantName} scored` : 'New score:';
          const quiz = quizName ? ` on ${quizName}` : '';
          return {
            title: `${score}/${total} on your quiz`,
            body: `${who} ${score} out of ${total}${quiz}. Tap for the leaderboard.`,
          };
        }
        return {
          title: `Your quiz has a new result`,
          body: `Open the leaderboard to see how they did.`,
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
