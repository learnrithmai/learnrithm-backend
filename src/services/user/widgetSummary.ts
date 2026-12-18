/**
 * Data for the home-screen widgets (iOS WidgetKit / Android Glance).
 * Reuses the same sources as the existing screens:
 *  - streak / XP / level: the UserProgress row GET /user/progress returns;
 *  - today's minutes: QuizResult.timeSpent (seconds) on the user's LOCAL day,
 *    the same day boundary the daily-task engine uses (startOfTodayLocal);
 *  - current course + next lesson: the course content JSON parsed with
 *    parseContentSections, the source GET /course/dashboard counts from.
 *  - exam + todaySession: the nearest upcoming exam and today's planned
 *    session for it (services/study/studyExams.getStudyToday); null without one.
 * Read-only: unlike GET /user/progress it never grants the daily-login bonus.
 */
import prisma from "@/config/db/prisma";
import { startOfTodayLocal } from "@/controllers/daily-task-controller";
import { parseContentSections } from "@/services/course/progressSync";
import { getStudyToday } from "@/services/study/studyExams";

/** No per-user goal is stored yet; the widget ring uses this default. */
export const DEFAULT_DAILY_GOAL_MINUTES = 15;

export interface WidgetSummary {
  streakDays: number;
  todayMinutes: number;
  dailyGoalMinutes: number;
  currentCourse: { id: string; title: string; nextLessonNumber: number; nextLessonTitle: string } | null;
  xp: number;
  level: number;
  exam: { subject: string; daysLeft: number; readiness: number } | null;
  todaySession: { minutes: number; title: string; done: boolean } | null;
}

/** First not-done lesson of a course's content (1-based number), or null. */
export function nextLessonFromContent(content: string | null | undefined): { number: number; title: string } | null {
  let n = 0;
  for (const section of parseContentSections(content)) {
    for (const lesson of (section?.subtopics || []) as any[]) {
      n++;
      if (lesson?.done !== true) {
        const title = typeof lesson?.title === "string" && lesson.title.trim() ? lesson.title.trim() : `Lesson ${n}`;
        return { number: n, title };
      }
    }
  }
  return null;
}

export async function getWidgetSummary(user: { id: string; email: string }): Promise<WidgetSummary> {
  const userRow = await prisma.user.findUnique({ where: { id: user.id }, select: { timezone: true } });
  const today = startOfTodayLocal(userRow?.timezone ?? null);

  const [progress, quizTime, courses, study] = await Promise.all([
    prisma.userProgress.findUnique({
      where: { userId: user.id },
      select: { currentStreak: true, currentXp: true, currentLevel: true },
    }),
    prisma.quizResult.aggregate({
      where: { userId: user.id, createdAt: { gte: today } },
      _sum: { timeSpent: true },
    }),
    prisma.course.findMany({
      where: { userEmail: user.email, completed: false },
      select: { id: true, title: true, mainTopic: true, content: true },
      orderBy: { updatedAt: "desc" },
      take: 5,
    }),
    // Exam mode is optional data: a failure here must never blank the widgets.
    getStudyToday(user.id).catch(() => ({ exam: null, session: null })),
  ]);

  let currentCourse: WidgetSummary["currentCourse"] = null;
  for (const c of courses) {
    const next = nextLessonFromContent(c.content);
    if (next) {
      currentCourse = {
        id: c.id,
        title: c.title || c.mainTopic || "Your course",
        nextLessonNumber: next.number,
        nextLessonTitle: next.title,
      };
      break;
    }
  }

  const seconds = Number(quizTime?._sum?.timeSpent ?? 0);
  return {
    streakDays: Number(progress?.currentStreak ?? 0),
    todayMinutes: Math.max(0, Math.round(seconds / 60)),
    dailyGoalMinutes: DEFAULT_DAILY_GOAL_MINUTES,
    currentCourse,
    xp: Number(progress?.currentXp ?? 0),
    level: Math.max(1, Number(progress?.currentLevel ?? 1)),
    exam: study.exam ? { subject: study.exam.subject, daysLeft: study.exam.daysLeft, readiness: study.exam.readiness } : null,
    todaySession: study.session ? { minutes: study.session.minutes, title: study.session.title, done: study.session.done } : null,
  };
}
