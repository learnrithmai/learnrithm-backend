/**
 * notifications/templates/daily.ts
 *
 * Daily learning nudge (spec Phase 8/31). One entry, multiple variants so the
 * selector can rotate copy and avoid message fatigue. Variants span the
 * requested flavors: progress, habit, course-continuation-light, direct,
 * academic.
 *
 * Tone: human, calm, encouraging — never pushy, never Duolingo-cheerful.
 * Each variant only uses a TemplateVars field when it is actually present and
 * falls back gracefully otherwise (no invented data).
 */
import { NotificationReason, NotificationType } from '@/notifications/constants';
import type {
  NotificationTemplateEntry,
  TemplateVars,
} from '@/notifications/types';

/** Format a 0–23 hour as a casual "7 PM" / "7 AM" label. */
function formatHour(hour: number): string {
  const h = ((hour % 24) + 24) % 24;
  const period = h < 12 ? 'AM' : 'PM';
  const display = h % 12 === 0 ? 12 : h % 12;
  return `${display} ${period}`;
}

export const DAILY_TEMPLATES: NotificationTemplateEntry[] = [
  {
    id: 'daily.learning',
    type: NotificationType.DAILY_LEARNING,
    reason: NotificationReason.DAILY_LEARNING_HABIT,
    priority: 4,
    variants: [
      // progress-focused — forward momentum, optionally toward a milestone
      (vars: TemplateVars) => {
        const { streak, nextMilestone, daysAway } = vars;
        if (
          typeof nextMilestone === 'number' &&
          typeof daysAway === 'number' &&
          daysAway > 0 &&
          daysAway <= 7
        ) {
          return {
            title: `A milestone in reach`,
            body: `You're ${daysAway} day${daysAway === 1 ? '' : 's'} from ${nextMilestone}. Today moves you closer.`,
          };
        }
        if (typeof streak === 'number' && streak > 0) {
          return {
            title: `Keep it moving`,
            body: `${streak} day${streak === 1 ? '' : 's'} of learning. One more keeps it moving.`,
          };
        }
        return {
          title: `Today's session`,
          body: `Every session adds up. Today's is ready when you are.`,
        };
      },

      // habit-focused — anchors the routine to the user's preferred time
      (vars: TemplateVars) => {
        const { preferredHour } = vars;
        if (typeof preferredHour === 'number') {
          return {
            title: `Your daily practice`,
            body: `Your usual time is around ${formatHour(preferredHour)}. A short session fits the rhythm.`,
          };
        }
        return {
          title: `Your daily practice`,
          body: `Same time each day turns into a habit. Today's is ready.`,
        };
      },

      // course-continuation-light — picks up where they left off, no pressure
      (vars: TemplateVars) => {
        const { courseName } = vars;
        if (courseName) {
          return {
            title: `Pick up where you left off`,
            body: `Your ${courseName} course is waiting. One lesson keeps it going.`,
          };
        }
        return {
          title: `Pick up where you left off`,
          body: `Your course is waiting. One lesson keeps it going.`,
        };
      },

      // direct — minimal, no ceremony
      () => ({
        title: `Today's learning`,
        body: `Ready when you are.`,
      }),

      // academic — measured, slightly intellectual
      () => ({
        title: `A note on practice`,
        body: `Consistency compounds. Today's material is queued and waiting.`,
      }),
    ],
  },
];
