/**
 * notifications/templates/course.ts
 *
 * Copy templates for course-lifecycle engagement:
 *   - COURSE_CONTINUATION: nudge a learner back into an in-progress course
 *   - COURSE_READY: announce a freshly-generated course is ready to start
 *
 * Voice (spec Phase 9C/9D/31/35): human, specific, never generic. We use the
 * real course/lesson name whenever we have it, and fall back to a still-human
 * non-specific line when we don't — never a raw `{{var}}`, and never "your
 * course" when a name is available. <=1 emoji, no all-caps, no invented facts.
 *
 * Owned file. Import contracts, don't redefine them.
 */

import { NotificationReason, NotificationType } from '@/notifications/constants';
import type {
  NotificationTemplateEntry,
  RenderedMessage,
  TemplateVars
} from '@/notifications/types';

// ─── tiny copy helpers (file-local) ───────────────────────────────────────────

/** Truthy non-empty string check (treats whitespace-only as missing). */
function hasValue(s: string | undefined | null): s is string {
  return Boolean(s && s.trim().length > 0);
}

/** Spell out 0–12 so copy reads warm ("Three lessons left"); digits from 13 on. */
function countWord(n: number): string {
  const words = [
    'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight',
    'nine', 'ten', 'eleven', 'twelve'
  ];
  return n >= 0 && n <= 12 ? words[n] : String(n);
}

/** Capitalize the first character (for count-word-led sentences). */
function capitalize(s: string): string {
  return s.length === 0 ? s : s[0].toUpperCase() + s.slice(1);
}

// ─── COURSE_CONTINUATION variants ─────────────────────────────────────────────
// reason COURSE_CONTINUATION, priority ~6. Pull the learner back into an
// in-progress course. Some variants reference progress ("halfway through",
// completed count, lessons left), some reference the specific lesson name where
// they stopped.

// Progress: completed count + course name.
const continueCompletedCount = (vars: TemplateVars): RenderedMessage => {
  const hasCourse = hasValue(vars.courseName);
  const done = vars.completedLessons;
  const title = hasCourse ? `Continue ${vars.courseName}` : 'Continue learning';
  let body: string;
  if (typeof done === 'number' && hasCourse) {
    const noun = done === 1 ? 'lesson' : 'lessons';
    body = `You've completed ${done} ${noun} in ${vars.courseName}. Keep going.`;
  } else if (typeof done === 'number') {
    const noun = done === 1 ? 'lesson' : 'lessons';
    body = `You've completed ${done} ${noun} so far. Keep going.`;
  } else if (hasCourse) {
    body = `Pick ${vars.courseName} back up where you left off.`;
  } else {
    body = 'Pick up where you left off. Keep going.';
  }
  return { title, body };
};

// Progress: "halfway through" — sanctioned good example.
const continueHalfway = (vars: TemplateVars): RenderedMessage => {
  const hasCourse = hasValue(vars.courseName);
  const title = hasCourse ? `Halfway through ${vars.courseName}` : 'Halfway there';
  const body = hasCourse
    ? `You're halfway through ${vars.courseName}. Pick it back up today.`
    : "You're halfway through this course. Pick it back up today.";
  return { title, body };
};

// Progress: lessons left + course name.
const continueLessonsLeft = (vars: TemplateVars): RenderedMessage => {
  const hasCourse = hasValue(vars.courseName);
  const left = vars.lessonsLeft;
  const title = hasCourse ? `Almost done with ${vars.courseName}` : 'Almost there';
  let body: string;
  if (typeof left === 'number' && left >= 0 && hasCourse) {
    const noun = left === 1 ? 'lesson left' : 'lessons left';
    body = `${capitalize(countWord(left))} ${noun} in ${vars.courseName}. Almost there.`;
  } else if (typeof left === 'number' && left >= 0) {
    const noun = left === 1 ? 'lesson left' : 'lessons left';
    body = `${capitalize(countWord(left))} ${noun} in this course. Almost there.`;
  } else if (hasCourse) {
    body = `You're close to finishing ${vars.courseName}. Keep going.`;
  } else {
    body = "You're close to the finish. Keep going.";
  }
  return { title, body };
};

// Specific lesson name where they stopped.
const continueStoppedAtLesson = (vars: TemplateVars): RenderedMessage => {
  const hasLesson = hasValue(vars.lessonName);
  const hasCourse = hasValue(vars.courseName);
  const title = hasCourse ? `Continue ${vars.courseName}` : 'Ready to continue?';
  const body = hasLesson
    ? `${vars.lessonName} is where you stopped. Ready to continue?`
    : hasCourse
      ? `You stopped in ${vars.courseName}. Ready to continue?`
      : 'Pick up where you left off. Ready to continue?';
  return { title, body };
};

// ─── COURSE_READY variants ────────────────────────────────────────────────────
// reason COURSE_READY, priority ~5. Freshly-generated course is ready to start.

const readyDirect = (vars: TemplateVars): RenderedMessage => {
  const hasCourse = hasValue(vars.courseName);
  const title = hasCourse ? `${vars.courseName} is ready` : 'Your course is ready';
  const body = hasCourse
    ? `Your course ${vars.courseName} is ready. Start whenever you are.`
    : 'Your new course is ready. Start whenever you are.';
  return { title, body };
};

const readyConversational = (vars: TemplateVars): RenderedMessage => {
  const hasCourse = hasValue(vars.courseName);
  const title = hasCourse ? `${vars.courseName} is ready` : 'Your course is ready';
  const body = hasCourse
    ? `Good news — ${vars.courseName} is ready for you.`
    : 'Good news — your new course is ready for you.';
  return { title, body };
};

const readyInvite = (vars: TemplateVars): RenderedMessage => {
  const hasCourse = hasValue(vars.courseName);
  const title = hasCourse ? `Start ${vars.courseName}` : 'Start your course';
  const body = hasCourse
    ? `${vars.courseName} is ready to start. Dive in when you've got a moment.`
    : "Your course is ready to start. Dive in when you've got a moment.";
  return { title, body };
};

// ─── Exports ──────────────────────────────────────────────────────────────────

export const COURSE_CONTINUATION_TEMPLATES: NotificationTemplateEntry[] = [
  {
    id: 'course.continuation.progress',
    type: NotificationType.COURSE_CONTINUATION,
    reason: NotificationReason.COURSE_CONTINUATION,
    priority: 6,
    variants: [
      continueCompletedCount,
      continueHalfway,
      continueLessonsLeft,
      continueStoppedAtLesson
    ]
  }
];

export const COURSE_READY_TEMPLATES: NotificationTemplateEntry[] = [
  {
    id: 'course.ready',
    type: NotificationType.COURSE_READY,
    reason: NotificationReason.COURSE_READY,
    priority: 5,
    variants: [readyDirect, readyConversational, readyInvite]
  }
];

/**
 * All course-flavored templates (continuation + ready). Canonical export per
 * house style; the per-reason arrays above are also exported for tests/grading.
 */
export const COURSE_TEMPLATES: NotificationTemplateEntry[] = [
  ...COURSE_CONTINUATION_TEMPLATES,
  ...COURSE_READY_TEMPLATES
];
