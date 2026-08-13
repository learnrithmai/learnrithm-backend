/**
 * notifications/templates/lesson.ts
 *
 * Copy templates for ABANDONED_LESSON engagement: a learner started a lesson
 * and drifted off. Nudge them back with a specific, human line.
 *
 * Voice (spec Phase 9C/9D/31/35): human, specific, never generic. Use the real
 * lesson name when present; fall back to a still-human non-specific line when
 * it's missing — never a raw `{{var}}`, never bare "your lesson" when a name
 * exists. <=1 emoji, no all-caps, no invented facts.
 *
 * Owned file. Import contracts, don't redefine them.
 */

import { NotificationReason, NotificationType } from '@/notifications/constants';
import type {
  NotificationTemplateEntry,
  RenderedMessage,
  TemplateVars
} from '@/notifications/types';

// ─── tiny copy helper (file-local) ────────────────────────────────────────────

/** Truthy non-empty string check (treats whitespace-only as missing). */
function hasValue(s: string | undefined | null): s is string {
  return Boolean(s && s.trim().length > 0);
}

// ─── ABANDONED_LESSON variants ────────────────────────────────────────────────
// reason ABANDONED_LESSON, priority ~5. Each variant names the lesson when we
// have it, and degrades to a non-specific but still-human line otherwise.

// "halfway through" — sanctioned good example.
const abandonedHalfway = (vars: TemplateVars): RenderedMessage => {
  const hasLesson = hasValue(vars.lessonName);
  const title = hasLesson ? `Finish ${vars.lessonName}` : 'Finish your lesson';
  const body = hasLesson
    ? `You were halfway through ${vars.lessonName}. Finish it when you're ready.`
    : "You were halfway through that lesson. Finish it when you're ready.";
  return { title, body };
};

// "still open" — sanctioned phrasing.
const abandonedStillOpen = (vars: TemplateVars): RenderedMessage => {
  const hasLesson = hasValue(vars.lessonName);
  const title = hasLesson ? `${vars.lessonName} is still open` : 'Your lesson is still open';
  const body = hasLesson
    ? `Your lesson on ${vars.lessonName} is still open.`
    : 'Your last lesson is still open whenever you want it.';
  return { title, body };
};

// "pick up where you left off"
const abandonedPickUp = (vars: TemplateVars): RenderedMessage => {
  const hasLesson = hasValue(vars.lessonName);
  const title = hasLesson ? `Resume ${vars.lessonName}` : 'Resume your lesson';
  const body = hasLesson
    ? `Pick up ${vars.lessonName} where you left off.`
    : 'Pick up that lesson where you left off.';
  return { title, body };
};

// "waiting for you"
const abandonedWaiting = (vars: TemplateVars): RenderedMessage => {
  const hasLesson = hasValue(vars.lessonName);
  const title = hasLesson ? `${vars.lessonName} is waiting` : 'Your lesson is waiting';
  const body = hasLesson
    ? `${vars.lessonName} is waiting for you. Resume whenever.`
    : 'Your lesson is waiting for you. Resume whenever.';
  return { title, body };
};

// ─── Exports ──────────────────────────────────────────────────────────────────

export const LESSON_TEMPLATES: NotificationTemplateEntry[] = [
  {
    id: 'lesson.abandoned',
    type: NotificationType.ABANDONED_LESSON,
    reason: NotificationReason.ABANDONED_LESSON,
    priority: 5,
    variants: [abandonedHalfway, abandonedStillOpen, abandonedPickUp, abandonedWaiting]
  }
];
