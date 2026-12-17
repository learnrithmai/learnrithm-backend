/**
 * notifications/templates/comeback.ts
 *
 * Copy for the "bring them back" rules (services/notifications/comebackRules.ts).
 * Voice: short, friendly, at most one emoji, never guilt-tripping. Each entry
 * has 3–4 variants; the selector rotates them per user + local day.
 */
import { NotificationReason, NotificationType } from '@/notifications/constants';
import type { NotificationTemplateEntry, TemplateVars } from '@/notifications/types';

function nextLesson(v: TemplateVars): string {
  return v.lessonNumber ? `lesson ${v.lessonNumber}` : 'your next lesson';
}
function course(v: TemplateVars): string {
  return v.courseName ? v.courseName : 'your course';
}
function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}
function recapLine(v: TemplateVars): string {
  const parts: string[] = [];
  if (v.lessonsThisWeek) parts.push(plural(v.lessonsThisWeek, 'lesson'));
  if (v.quizzesThisWeek) parts.push(plural(v.quizzesThisWeek, 'quiz').replace('quizs', 'quizzes'));
  if (v.xpThisWeek) parts.push(`${v.xpThisWeek} XP`);
  if (v.streak && v.streak > 0) parts.push(`a ${v.streak}-day streak`);
  return parts.length ? parts.join(', ') : 'some solid learning';
}

export const COMEBACK_TEMPLATES: NotificationTemplateEntry[] = [
  {
    id: 'comeback.course',
    type: NotificationType.COURSE_CONTINUATION,
    reason: NotificationReason.COMEBACK_COURSE,
    priority: 4,
    variants: [
      (v) => ({ title: `Pick up ${course(v)}`, body: `${capitalize(nextLesson(v))} is next. It only takes a few minutes.` }),
      (v) => ({ title: `${capitalize(nextLesson(v))} is ready`, body: `Your spot in ${course(v)} is saved. Jump back in?` }),
      (v) => ({ title: 'Your course is waiting 📚', body: `Continue ${course(v)}: ${nextLesson(v)} is up next.` }),
      (v) => ({ title: 'Ready for the next one?', body: `${course(v)} is right where you left it. ${capitalize(nextLesson(v))} awaits.` })
    ]
  },
  {
    id: 'comeback.level_close',
    type: NotificationType.REENGAGEMENT,
    reason: NotificationReason.COMEBACK_LEVEL_CLOSE,
    priority: 4,
    variants: [
      (v) => ({ title: `You're ${v.xpToNext} XP from level ${v.newLevel}`, body: 'One quick quiz could get you there.' }),
      (v) => ({ title: `Level ${v.newLevel} is so close ⚡`, body: `Just ${v.xpToNext} XP to go. Want to finish it today?` }),
      (v) => ({ title: 'Almost there', body: `${v.xpToNext} XP until level ${v.newLevel}. A short lesson should do it.` })
    ]
  },
  {
    id: 'comeback.weekly_recap',
    type: NotificationType.REENGAGEMENT,
    reason: NotificationReason.COMEBACK_WEEKLY_RECAP,
    priority: 3,
    variants: [
      (v) => ({ title: 'Your week in review', body: `This week: ${recapLine(v)}. Nice work!` }),
      (v) => ({ title: 'What a week 🎉', body: `You did ${recapLine(v)}. Ready for next week?` }),
      (v) => ({ title: 'Weekly recap', body: `${capitalize(recapLine(v))} this week. Keep it rolling.` })
    ]
  },
  {
    id: 'comeback.fresh_week',
    type: NotificationType.REENGAGEMENT,
    reason: NotificationReason.COMEBACK_FRESH_WEEK,
    priority: 2,
    variants: [
      () => ({ title: 'A fresh week starts tomorrow', body: 'Five minutes a day adds up. Want to start with a quick quiz?' }),
      () => ({ title: 'New week, clean slate 🌱', body: 'Pick one small thing to learn this week.' }),
      () => ({ title: 'Ready for a new week?', body: 'Your courses and quizzes are here whenever you are.' })
    ]
  },
  {
    id: 'comeback.leaderboard_passed',
    type: NotificationType.REENGAGEMENT,
    reason: NotificationReason.COMEBACK_LEADERBOARD_PASSED,
    priority: 4,
    variants: [
      () => ({ title: 'Someone just passed you', body: 'You slipped a spot on the weekly leaderboard. One quiz could win it back.' }),
      () => ({ title: 'Leaderboard update 🏆', body: 'Someone just moved ahead of you this week. Want to take your spot back?' }),
      () => ({ title: "It's getting close", body: 'A classmate just passed you on the weekly ranking.' })
    ]
  },
  {
    id: 'comeback.we_miss_you',
    type: NotificationType.REENGAGEMENT,
    reason: NotificationReason.COMEBACK_WE_MISS_YOU,
    priority: 2,
    variants: [
      () => ({ title: 'We miss you 👋', body: "It's been a while. Your courses are saved whenever you want to come back." }),
      () => ({ title: 'Still curious?', body: 'Your learning is right where you left it. Drop in anytime.' }),
      () => ({ title: 'Come say hi', body: 'A quick quiz is a nice way to ease back in.' })
    ]
  }
];

function capitalize(s: string): string {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}
