/**
 * notifications/templates/reengagement.ts
 *
 * Re-engagement ladder copy (spec Phase 9I/31/37).
 *
 * Voice: human, never guilt-tripping, never "WE MISS YOU!". Uses REAL context
 * (unfinished course, last subject) when available and falls back to a calm
 * habit message. The final stage signals we'll quiet down — protecting the
 * notification permission matters more than one more nudge.
 *
 * Three entries, one per ladder stage / reason. Uses vars.daysInactive plus
 * whichever of courseName / lessonName / subject is present.
 */

import { NotificationReason, NotificationType } from '@/notifications/constants';
import type {
  NotificationTemplateEntry,
  RenderedMessage,
  TemplateVars
} from '@/notifications/types';

// ─── Small helpers ───────────────────────────────────────────────────────────

/** Prefer the most specific piece of unfinished-work context available. */
function unfinishedName(vars: TemplateVars): string | undefined {
  return vars.courseName ?? vars.lessonName;
}

/** A calm, honest "days since" prefix when we actually know the count. */
function daysPrefix(vars: TemplateVars, fallback = 'A few days off.'): string {
  const d = vars.daysInactive;
  if (d == null) return fallback;
  if (d <= 1) return 'A day since you last learned.';
  return `${d} days since you last learned.`;
}

// ─── Templates ───────────────────────────────────────────────────────────────

export const REENGAGEMENT_TEMPLATES: NotificationTemplateEntry[] = [
  // ── Stage 1: unfinished work ──────────────────────────────────────────────
  {
    id: 'reengagement.unfinished',
    type: NotificationType.REENGAGEMENT,
    reason: NotificationReason.REENGAGEMENT_UNFINISHED,
    priority: 3,
    variants: [
      // 1 — Course / lesson first, fall back to a calm generic.
      (vars: TemplateVars): RenderedMessage => {
        const name = unfinishedName(vars);
        const body = name
          ? `Pick "${name}" back up where you left off.`
          : 'You still have an unfinished course waiting.';
        return { title: 'Pick up where you left off', body };
      },

      // 2 — Subject first (when the last topic is what we know).
      (vars: TemplateVars): RenderedMessage => {
        const body = vars.subject
          ? `Your last lesson was on ${vars.subject}. Ready to continue?`
          : vars.lessonName
            ? `Ready to pick "${vars.lessonName}" back up?`
            : 'Ready to pick up where you left off?';
        return { title: 'Continue learning', body };
      },

      // 3 — Honest, no guilt, anchored on the unfinished course.
      (vars: TemplateVars): RenderedMessage => ({
        title: 'Unfinished course',
        body: 'You still have an unfinished course waiting for you.'
      }),

      // 4 — Days-aware, still warm rather than blaming.
      (vars: TemplateVars): RenderedMessage => {
        const d = vars.daysInactive;
        const body =
          d != null
            ? `It's been ${d} ${d === 1 ? 'day' : 'days'}. An unfinished course is still waiting for you.`
            : 'An unfinished course is still waiting for you.';
        return { title: 'Pick up where you left off', body };
      }
    ]
  },

  // ── Stage 2: habit-focused (no specific work to dangle) ───────────────────
  {
    id: 'reengagement.habit',
    type: NotificationType.REENGAGEMENT,
    reason: NotificationReason.REENGAGEMENT_HABIT,
    priority: 3,
    variants: [
      // 1 — Low-friction invitation.
      (): RenderedMessage => ({
        title: 'Study routine',
        body: 'Want to get back to your study routine?'
      }),

      // 2 — Reframes the ask as small.
      (): RenderedMessage => ({
        title: 'A small step',
        body: 'A short session today rebuilds the habit.'
      }),

      // 3 — Days-aware, normalises the gap.
      (vars: TemplateVars): RenderedMessage => ({
        title: 'Study routine',
        body:
          vars.daysInactive != null
            ? `${daysPrefix(vars)} A short session today is enough to restart.`
            : 'A few days off is normal. A short session restarts the habit.'
      }),

      // 4 — No pressure, lowers the bar.
      (): RenderedMessage => ({
        title: 'A small step',
        body: 'No pressure — five minutes is enough to keep the habit alive.'
      }),

      // 5 — Gentle "we miss you" (the ladder stops after reengagementMaxDay).
      (): RenderedMessage => ({
        title: 'We miss you 👋',
        body: 'Your lessons are right where you left them. Five minutes is plenty.'
      })
    ]
  },

  // ── Stage 3: final (day 7) — quiet down, no guilt ─────────────────────────
  {
    id: 'reengagement.final',
    type: NotificationType.REENGAGEMENT,
    reason: NotificationReason.REENGAGEMENT_FINAL,
    priority: 3,
    variants: [
      // 1 — Primary: signals frequency will drop.
      (): RenderedMessage => ({
        title: "Whenever you're ready",
        body: "We'll quiet down for a while. Your courses are here whenever you're ready."
      }),

      // 2 — Same intent, varied phrasing.
      (): RenderedMessage => ({
        title: 'A pause',
        body: 'No more reminders from us for a bit. The courses will be waiting when you want them.'
      }),

      // 3 — Frames this as the last nudge, not a guilt trip.
      (): RenderedMessage => ({
        title: "Whenever you're ready",
        body: "This is the last nudge for now. Your learning is right where you left it."
      }),

      // 4 — Days-aware, still leaves the door open.
      (vars: TemplateVars): RenderedMessage => {
        const d = vars.daysInactive;
        const body =
          d != null
            ? `It's been ${d} ${d === 1 ? 'day' : 'days'}. We'll step back after this — your courses stay here.`
            : "We'll step back after this — your courses stay here whenever you're ready.";
        return { title: 'A pause', body };
      }
    ]
  }
];
