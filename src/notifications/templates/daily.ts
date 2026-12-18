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

type Line = { title: string; body: string } | null;

// Each builder needs real data (streak, milestone, course, usual hour) and
// returns null without it.
function progressLine(vars: TemplateVars): Line {
  const { streak, nextMilestone, daysAway, courseName } = vars;
  if (typeof nextMilestone === 'number' && typeof daysAway === 'number' && daysAway > 0 && daysAway <= 7) {
    return {
      title: `${daysAway} day${daysAway === 1 ? '' : 's'} from a ${nextMilestone}-day streak`,
      body: courseName ? `One ${courseName} lesson today moves you closer.` : `One session today moves you closer.`,
    };
  }
  if (typeof streak === 'number' && streak > 0) {
    return {
      title: `Day ${streak + 1} is up for grabs`,
      body: courseName
        ? `${streak} day${streak === 1 ? '' : 's'} so far. Your next ${courseName} lesson keeps it going.`
        : `${streak} day${streak === 1 ? '' : 's'} of learning so far. One session keeps it going.`,
    };
  }
  return null;
}

function habitLine(vars: TemplateVars): Line {
  const { preferredHour, courseName } = vars;
  if (typeof preferredHour !== 'number') return null;
  return courseName
    ? { title: `Your ${formatHour(preferredHour)} ${courseName} slot`, body: `This is usually when you study. Your next lesson is ready.` }
    : { title: `Your usual ${formatHour(preferredHour)} session`, body: `This is usually when you study. Ten minutes keeps the rhythm.` };
}

function courseLine(vars: TemplateVars): Line {
  const { courseName } = vars;
  return courseName
    ? { title: `Pick up ${courseName}`, body: `Your next ${courseName} lesson is where you left it.` }
    : null;
}

const BUILDERS = [progressLine, habitLine, courseLine];

/** Variant i leads with builder i and falls through to the others; with no
 *  real data at all it returns an empty title and the engine drops it. */
function variantAt(i: number) {
  return (vars: TemplateVars) => {
    for (let k = 0; k < BUILDERS.length; k++) {
      const line = BUILDERS[(i + k) % BUILDERS.length](vars);
      if (line) return line;
    }
    return { title: '', body: '' };
  };
}

export const DAILY_TEMPLATES: NotificationTemplateEntry[] = [
  {
    id: 'daily.learning',
    type: NotificationType.DAILY_LEARNING,
    reason: NotificationReason.DAILY_LEARNING_HABIT,
    priority: 4,
    variants: [variantAt(0), variantAt(1), variantAt(2)],
  },
];
