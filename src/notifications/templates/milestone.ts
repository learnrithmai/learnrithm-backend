/**
 * notifications/templates/milestone.ts
 *
 * Streak milestone copy (spec Phase 6/7/9H/31).
 *
 * Voice: human recognition of real commitment — never hype. The message
 * weight scales to the streak tier: a 3-day streak is "the routine is
 * starting to stick"; 365 days is "one full year of showing up". ≤1 emoji,
 * no all-caps, no exclamation spam, no "BOSS MOVE"/"slay".
 *
 * Uses vars.streak, vars.nextMilestone, vars.daysAway.
 */

import { NotificationReason, NotificationType } from '@/notifications/constants';
import type {
  NotificationTemplateEntry,
  RenderedMessage,
  TemplateVars
} from '@/notifications/types';

// ─── Tier helpers ────────────────────────────────────────────────────────────

/**
 * Streak tiers map copy weight to commitment level. Aligned with the
 * milestone ladder in NOTIFICATION_CONFIG.milestones:
 *   small  (3,7)            — routine forming
 *   medium (14,21,30)       — consistency showing
 *   large  (50,75,100,...)  — serious commitment
 *   year   (365,500,1000)   — identity / one full year
 */
type Tier = 'small' | 'medium' | 'large' | 'year';

function tierOf(streak: number | undefined): Tier {
  // Aligned to the actual milestone ladder [3, 7, 14, 30, 60, 90, 180, 365]:
  // 3/7 → small, 14/30 → medium, 60/90/180 → large, 365 → year. (The old
  // boundaries — e.g. 'large' at ≥50 — sat between milestones, so day 30
  // got medium copy while day 60 jumped two tiers.)
  const s = streak ?? 0;
  if (s >= 365) return 'year';
  if (s >= 60) return 'large';
  if (s >= 14) return 'medium';
  return 'small';
}

/** Render tier-scaled copy when streak is known, else a graceful fallback. */
function tierBody(
  vars: TemplateVars,
  map: Record<Tier, (n: number) => string>,
  fallback: string
): string {
  const s = vars.streak;
  if (s == null) return fallback;
  return map[tierOf(s)](s);
}

// ─── Templates ───────────────────────────────────────────────────────────────

export const MILESTONE_TEMPLATES: NotificationTemplateEntry[] = [
  {
    id: 'streak.milestone',
    type: NotificationType.STREAK_MILESTONE,
    reason: NotificationReason.STREAK_MILESTONE,
    priority: 7,
    variants: [
      // 1 — Recognition scaled to the size of the streak.
      (vars: TemplateVars): RenderedMessage => ({
        title:
          vars.streak != null ? `${vars.streak} days` : 'Streak milestone',
        body: tierBody(
          vars,
          {
            small: n => `${n} days in a row. The routine is starting to stick.`,
            medium: n => `${n} days straight. Consistency is showing.`,
            large: n => `${n} days. That's real commitment.`,
            year: n => `${n} days. One full year of showing up.`
          },
          'Your daily streak is taking shape.'
        )
      }),

      // 2 — Forward look toward the next milestone, when we have one.
      (vars: TemplateVars): RenderedMessage => {
        const next = vars.nextMilestone;
        const away = vars.daysAway;
        let body: string;
        if (next != null && away != null && away > 0) {
          body = `${away} days from ${next}. A steady pace gets you there.`;
        } else if (next != null) {
          body = `Next milestone ahead: ${next} days.`;
        } else {
          body = tierBody(
            vars,
            {
              small: () => 'A good run so far. The next marker comes soon.',
              medium: () => 'Solid stretch. The next milestone is within reach.',
              large: () => 'A long way in. The next marker is still ahead.',
              year: () => 'Past a year. The streak is the milestone now.'
            },
            'A steady run. The next marker is ahead.'
          );
        }
        return {
          title: 'Next milestone',
          body
        };
      },

      // 3 — Identity framing: consistency becoming part of who they are.
      (vars: TemplateVars): RenderedMessage => ({
        title: 'A marker worth noting',
        body: tierBody(
          vars,
          {
            small: () =>
              'Every day you show up, the habit gets a little stronger.',
            medium: () => 'Daily learning is becoming part of your routine.',
            large: () =>
              'This kind of consistency becomes part of who you are.',
            year: () =>
              "A year in, learning isn't a streak anymore — it's just your day."
          },
          'Showing up daily is starting to mean something.'
        )
      }),

      // 4 — Calm acknowledgement, lets the number do the work.
      (vars: TemplateVars): RenderedMessage => ({
        title: 'Keeping it going',
        body: tierBody(
          vars,
          {
            small: n => `${n} days. A good rhythm.`,
            medium: n => `${n} days and counting. Steady work.`,
            large: n => `${n} days is no small thing.`,
            year: n => `${n} days. Worth a moment to take in.`
          },
          'A few days in. Good rhythm.'
        )
      })
    ]
  }
];
