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
        // "Still alive" reads overwrought for a 1–6 day streak — calm and plain.
        return {
          title: `Keep your streak going`,
          body: `One session today keeps your streak intact.`,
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
            body: `You're on day ${streak}. Today makes it ${streak + 1}.`,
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

  // ─── Streak broken (restore window open) ─────────────────────────────────
  {
    id: 'streak.broken',
    type: NotificationType.STREAK_BROKEN,
    reason: NotificationReason.STREAK_BROKEN,
    priority: 8,
    variants: [
      // restore hint — the 48h window makes this time-sensitive
      (vars: TemplateVars) => {
        const streak = vars.streak ?? 0;
        if (streak >= 3) {
          return {
            title: `Your ${streak}-day streak ended`,
            body: `It can be brought back within 2 days — after that it starts fresh. One session today is still worth logging.`,
          };
        }
        return {
          title: `Your streak ended`,
          body: `It can be restored within 2 days. And either way, today's session still counts.`,
        };
      },
      // plain acknowledgment — no pitch, just honesty + forward look
      () => ({
        title: `Streak reset`,
        body: `Every streak ends somewhere. The next one starts with today's session.`,
      }),
      // perspective for long streaks
      (vars: TemplateVars) => {
        const streak = vars.streak ?? 0;
        if (streak >= 30) {
          return {
            title: `A ${streak}-day run ended`,
            body: `That run still counts — it's your longest yet to beat. Today starts the next one.`,
          };
        }
        return {
          title: `Streak reset`,
          body: `Streaks are for momentum, not pressure. Pick it back up today.`,
        };
      },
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

  // ─── Streak milestone ─────────────────────────────────────────────────────
  // NOTE: the milestone entry lives ONLY in templates/milestone.ts (tiered
  // copy aligned to the milestone ladder). This module previously carried a
  // duplicate entry whose tier helpers gated at 100/365 — thresholds that sit
  // between actual milestones (the ladder is 3/7/14/30/60/90/180/365), so its
  // "≥100" branch could only ever render at 180. Removed to keep one source
  // of milestone copy.
];
