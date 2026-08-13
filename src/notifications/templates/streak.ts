/**
 * notifications/templates/streak.ts
 *
 * Streak lifecycle copy (spec Phase 8/31):
 *   - STREAK_AT_RISK    : loss aversion, but calm. Tone scales with streak
 *                         length (short → encouraging routine, long → identity).
 *   - STREAK_EXTENDED   : low-key same-day confirmation, never pushy.
 *   - STREAK_MILESTONE  : tiered recognition (7 / 30 / 100 / 365).
 *
 * Hard rules honored: no "don't lose your streak!!!", no "we miss you", no
 * all-caps shouting, no exclamation spam. Each variant falls back cleanly when
 * its preferred var is absent.
 */
import { NotificationReason, NotificationType } from '@/notifications/constants';
import type {
  NotificationTemplateEntry,
  TemplateVars,
} from '@/notifications/types';

export const STREAK_TEMPLATES: NotificationTemplateEntry[] = [
  // ─── Streak at risk ──────────────────────────────────────────────────────
  {
    id: 'streak.at_risk',
    type: NotificationType.STREAK_AT_RISK,
    reason: NotificationReason.STREAK_AT_RISK,
    priority: 8,
    variants: [
      // identity — leans on the streak as part of who they are (long streaks)
      (vars: TemplateVars) => {
        const streak = vars.streak ?? 0;
        if (streak >= 30) {
          return {
            title: `Your streak is still alive`,
            body: `${streak} days of showing up. One session keeps it going.`,
          };
        }
        if (streak >= 7) {
          return {
            title: `Your streak is still alive`,
            body: `${streak} days and counting. One session today holds the line.`,
          };
        }
        return {
          title: `Your streak is still alive`,
          body: `One session today is all it takes to keep your streak intact.`,
        };
      },

      // habit — encouraging routine (short streaks)
      (vars: TemplateVars) => {
        const streak = vars.streak ?? 0;
        if (streak > 0 && streak < 7) {
          return {
            title: `Keep the rhythm going`,
            body: `You're ${streak} day${streak === 1 ? '' : 's'} in. A short session settles the habit.`,
          };
        }
        return {
          title: `Keep the rhythm going`,
          body: `A few minutes today is all the habit needs to take root.`,
        };
      },

      // milestone-anticipation — surfaces a close milestone, else falls back
      (vars: TemplateVars) => {
        const { nextMilestone, daysAway } = vars;
        if (
          typeof nextMilestone === 'number' &&
          typeof daysAway === 'number' &&
          daysAway > 0 &&
          daysAway <= 3
        ) {
          return {
            title: `Almost at a milestone`,
            body: `You're ${daysAway} day${daysAway === 1 ? '' : 's'} from ${nextMilestone}. Today keeps it within reach.`,
          };
        }
        const streak = vars.streak ?? 0;
        if (streak > 0) {
          return {
            title: `Keep your streak going`,
            body: `Day ${streak} is one session away from day ${streak + 1}.`,
          };
        }
        return {
          title: `Keep your streak going`,
          body: `One session today keeps your streak where it is.`,
        };
      },

      // plain — no numbers, calm nudge
      () => ({
        title: `Today's session`,
        body: `One session today keeps your streak right where it is.`,
      }),
    ],
  },

  // ─── Streak extended (same-day confirmation) ────────────────────────────
  {
    id: 'streak.extended',
    type: NotificationType.STREAK_EXTENDED,
    reason: NotificationReason.STREAK_EXTENDED,
    priority: 3,
    variants: [
      (vars: TemplateVars) => {
        const { streak } = vars;
        if (typeof streak === 'number') {
          return { title: `Day complete`, body: `Nice work. Day ${streak} complete.` };
        }
        return { title: `Session complete`, body: `Nice work. Today's session is logged.` };
      },
      (vars: TemplateVars) => {
        const { streak } = vars;
        if (typeof streak === 'number') {
          return { title: `Logged`, body: `Day ${streak} logged. Steady progress.` };
        }
        return { title: `Logged`, body: `Session logged. Steady progress.` };
      },
      (vars: TemplateVars) => {
        const { streak } = vars;
        if (typeof streak === 'number') {
          return { title: `Steady`, body: `That's ${streak} in a row. Quiet, consistent work.` };
        }
        return { title: `Steady`, body: `Another session done. Quiet, consistent work.` };
      },
    ],
  },

  // ─── Streak milestone (tiered recognition) ──────────────────────────────
  {
    id: 'streak.milestone',
    type: NotificationType.STREAK_MILESTONE,
    reason: NotificationReason.STREAK_MILESTONE,
    priority: 7,
    variants: [
      // recognition
      (vars: TemplateVars) => {
        const { streak } = vars;
        if (typeof streak !== 'number') {
          return {
            title: `Milestone reached`,
            body: `A new milestone reached. Consistency is paying off.`,
          };
        }
        return { title: `Milestone reached`, body: milestoneRecognition(streak) };
      },
      // identity
      (vars: TemplateVars) => {
        const { streak } = vars;
        if (typeof streak !== 'number') {
          return {
            title: `Milestone reached`,
            body: `A new milestone. Learning is becoming part of your routine.`,
          };
        }
        return { title: `Milestone reached`, body: milestoneIdentity(streak) };
      },
      // forward-looking
      (vars: TemplateVars) => {
        const { streak } = vars;
        if (typeof streak !== 'number') {
          return {
            title: `Milestone reached`,
            body: `A new milestone. The next one starts with one session.`,
          };
        }
        return { title: `Milestone reached`, body: milestoneForward(streak) };
      },
    ],
  },
];

function milestoneRecognition(streak: number): string {
  if (streak >= 365) return `${streak} days. That's a year of learning, give or take. Remarkable.`;
  if (streak >= 100) return `${streak} days of learning. That's serious commitment.`;
  if (streak >= 30) return `${streak} days. Your consistency is starting to show.`;
  return `${streak} days. A real start.`;
}

function milestoneIdentity(streak: number): string {
  if (streak >= 365) return `${streak} days in. Learning is clearly part of how you operate.`;
  if (streak >= 100) return `${streak} days. Consistency like this turns into expertise.`;
  if (streak >= 30) return `${streak} days of showing up. That's becoming a habit.`;
  return `${streak} days in. The habit is taking shape.`;
}

function milestoneForward(streak: number): string {
  if (streak >= 365) return `${streak} days and still going. The next session is where this continues.`;
  if (streak >= 100) return `${streak} days done. The foundation only gets stronger from here.`;
  if (streak >= 30) return `${streak} days in. You're well placed for the next stretch.`;
  return `${streak} days done. The momentum is yours to keep.`;
}
