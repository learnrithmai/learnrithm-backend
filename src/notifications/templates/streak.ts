/**
 * notifications/templates/streak.ts
 *
 * Streak lifecycle copy (spec Phase 8/31):
 *   - STREAK_AT_RISK    : loss aversion, but calm. Tone scales with streak
 *                         length (short → encouraging routine, long → identity).
 *   - STREAK_EXTENDED   : low-key same-day confirmation, never pushy.
 *   - STREAK_MILESTONE  : tiered recognition (7 / 30 / 100 / 365).
 *
 * Duolingo-style but kind: short, friendly, escalating with streak length,
 * at most one emoji, no guilt-tripping, no all-caps. Each variant branches on
 * the streak tier so the copy grows with the streak, and the engine rotates
 * variants per user per local day (no repeat on consecutive days).
 *   - STREAK_AT_RISK     : evening nudge (20:00 local)
 *   - STREAK_LAST_CHANCE : late-evening last call (21:00 local, before quiet hours)
 *   - STREAK_EXTENDED    : "streak saved" — only sent when an at-risk nudge
 *                          went out that day (closes the loop)
 */
import { NotificationReason, NotificationType } from '@/notifications/constants';
import type {
  NotificationTemplateEntry,
  TemplateVars,
} from '@/notifications/types';

/** Streak tiers drive escalation: the longer the streak, the more it matters. */
type StreakTier = 'none' | 'start' | 'building' | 'strong' | 'legend';

export function streakTier(streak: number | undefined): StreakTier {
  const s = streak ?? 0;
  if (s < 1) return 'none';
  if (s < 3) return 'start';
  if (s < 14) return 'building';
  if (s < 50) return 'strong';
  return 'legend';
}

const days = (n: number) => `${n}-day`;

export const STREAK_TEMPLATES: NotificationTemplateEntry[] = [
  // ─── Streak at risk (evening) ────────────────────────────────────────────
  {
    id: 'streak.at_risk',
    type: NotificationType.STREAK_AT_RISK,
    reason: NotificationReason.STREAK_AT_RISK,
    priority: 8,
    variants: [
      (vars: TemplateVars) => {
        const s = vars.streak ?? 0;
        switch (streakTier(s)) {
          case 'legend':
            return { title: `${s} days and counting 🔥`, body: `That's rare. One short lesson tonight keeps it alive.` };
          case 'strong':
            return { title: `Your ${days(s)} streak ends at midnight`, body: `One quick lesson keeps all ${s} days.` };
          case 'building':
            return { title: `Your ${days(s)} streak ends at midnight`, body: `A 5-minute lesson keeps it going.` };
          case 'start':
            return { title: `Keep it going 🔥`, body: `You're on a ${days(s)} streak. A quick lesson keeps it alive.` };
          default:
            return { title: `Time for today's lesson`, body: `A few minutes is all it takes.` };
        }
      },
      (vars: TemplateVars) => {
        const s = vars.streak ?? 0;
        switch (streakTier(s)) {
          case 'legend':
          case 'strong':
            return { title: `${s} days strong`, body: `Your streak is waiting for today's lesson. Keep the run going.` };
          case 'building':
            return { title: `Day ${s + 1} is up for grabs`, body: `Finish one lesson before midnight to keep your streak.` };
          case 'start':
            return { title: `Day ${s + 1} is up for grabs`, body: `One lesson today and your streak keeps growing.` };
          default:
            return { title: `Quick lesson?`, body: `Kito has today's lesson ready for you.` };
        }
      },
      (vars: TemplateVars) => {
        const s = vars.streak ?? 0;
        const { nextMilestone, daysAway } = vars;
        if (typeof nextMilestone === 'number' && typeof daysAway === 'number' && daysAway > 0 && daysAway <= 3) {
          return {
            title: `${daysAway} day${daysAway === 1 ? '' : 's'} from ${nextMilestone}`,
            body: `Keep your ${days(s)} streak tonight and the milestone stays in reach.`,
          };
        }
        if (s >= 1) {
          return { title: `Your streak needs you tonight`, body: `Keep your ${days(s)} streak with one quick lesson.` };
        }
        return { title: `Your streak needs you tonight`, body: `One quick lesson keeps it going.` };
      },
      (vars: TemplateVars) => {
        const s = vars.streak ?? 0;
        if (s >= 1) {
          return { title: `Still time today`, body: `Two minutes is enough to keep your ${days(s)} streak.` };
        }
        return { title: `Still time today`, body: `Two minutes is enough to keep your streak.` };
      },
    ],
  },

  // ─── Streak last chance (late evening, only if still not done) ───────────
  {
    id: 'streak.last_chance',
    type: NotificationType.STREAK_AT_RISK,
    reason: NotificationReason.STREAK_LAST_CHANCE,
    priority: 9,
    variants: [
      (vars: TemplateVars) => {
        const s = vars.streak ?? 0;
        return s >= 1
          ? { title: `Last call for your ${days(s)} streak`, body: `A couple of hours left today. One quick lesson keeps it.` }
          : { title: `Last call for today`, body: `A couple of hours left. One quick lesson keeps your streak.` };
      },
      (vars: TemplateVars) => {
        const s = vars.streak ?? 0;
        if (streakTier(s) === 'legend' || streakTier(s) === 'strong') {
          return { title: `Don't let ${s} days slip`, body: `Still time tonight. One short lesson saves your streak.` };
        }
        return { title: `Quick one before bed?`, body: s >= 1 ? `One short lesson saves your ${days(s)} streak.` : `One short lesson saves your streak.` };
      },
      (vars: TemplateVars) => {
        const s = vars.streak ?? 0;
        return { title: `Still time tonight 🌙`, body: s >= 1 ? `Your ${days(s)} streak is waiting. Two minutes is enough.` : `Your streak is waiting. Two minutes is enough.` };
      },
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

  // ─── Streak saved / extended (closes the loop after an at-risk nudge) ─────
  {
    id: 'streak.extended',
    type: NotificationType.STREAK_EXTENDED,
    reason: NotificationReason.STREAK_EXTENDED,
    priority: 3,
    variants: [
      (vars: TemplateVars) => {
        const s = vars.streak;
        return typeof s === 'number'
          ? { title: `Streak saved 🔥`, body: `Day ${s} done. See you tomorrow.` }
          : { title: `Streak saved 🔥`, body: `Today's lesson is done. See you tomorrow.` };
      },
      (vars: TemplateVars) => {
        const s = vars.streak;
        return typeof s === 'number'
          ? { title: `Nice save`, body: `Your streak is now ${s} days.` }
          : { title: `Nice save`, body: `Your streak lives on.` };
      },
      (vars: TemplateVars) => {
        const s = vars.streak;
        return typeof s === 'number'
          ? { title: `Day ${s}, locked in`, body: `That's how streaks are built.` }
          : { title: `Locked in`, body: `That's how streaks are built.` };
      },
    ],
  },

  // NOTE: the milestone entry lives ONLY in templates/milestone.ts.
];
