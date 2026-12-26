/**
 * "Class is in session": a daily ~15-minute class on the student's weakest topic.
 *
 * Topic, first that exists: today's study-plan session → weakest concept by
 * mastery → the topic they've missed most in recent quizzes → their exam → open
 * (the teacher asks what they want to work on).
 *
 * A daily class that ran at least DAILY_MIN_SECONDS (measured by the server)
 * counts once per local day: study time + a LEARNING_SESSION_COMPLETED event
 * (also the replay marker) + the streak, through the app's own streak service.
 */
import prisma from "@/config/db/prisma";
import logger from "@/utils/chalkLogger";
import { ActivityEventType } from "@/notifications/constants";
import { newUserProgressCreate } from "@/utils/userProgressDefaults";
import { applyStreakAdvanceOnActivity } from "@/services/streakService";
import { getWeakConcepts } from "@/services/mastery/conceptMasteryService";
import { getStudyToday, recentResults, weakTopicsFromResults } from "@/services/study/studyExams";
import { getPrefs } from "./teacherStore";

export const DAILY_MINUTES = 15;
export const DAILY_MIN_SECONDS = 5 * 60;

export type DailySource = "plan" | "mastery" | "quizzes" | "exam" | "open";

export interface DailyTopic {
  topic: string | null;
  subject: string | null;
  source: DailySource;
  /** One line for the student: why this topic today. */
  reason: string;
}

/** yyyy-MM-dd in the student's time zone. */
export function localDate(now: Date, tz: string | null | undefined): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: tz || "UTC", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

export async function pickDailyTopic(userId: string, now = new Date()): Promise<DailyTopic> {
  try {
    const today = await getStudyToday(userId, now);
    if (today.session && !today.session.done && today.session.topic) {
      return {
        topic: today.session.topic,
        subject: today.exam?.subject ?? null,
        source: "plan",
        reason: today.exam ? `Next in your study plan for ${today.exam.subject}.` : "Next in your study plan.",
      };
    }
  } catch {
    /* no plan */
  }
  const [weak] = await getWeakConcepts(userId, { limit: 1 }).catch(() => []);
  if (weak?.topic) {
    return { topic: weak.topic, subject: weak.subject ?? null, source: "mastery", reason: "This is the topic you're least sure of right now." };
  }
  try {
    const missed = weakTopicsFromResults(await recentResults(userId, now))
      .filter((t) => t.total > 0 && t.missed > 0)
      .sort((a, b) => b.missed / b.total - a.missed / a.total)[0];
    if (missed) return { topic: missed.topic, subject: null, source: "quizzes", reason: "You've missed the most questions on this in your recent quizzes." };
  } catch {
    /* no quizzes */
  }
  const prefs = await getPrefs(userId).catch(() => null);
  if (prefs) {
    const exam = `${prefs.examName}${prefs.subjectName ? ` ${prefs.subjectName}` : ""}`;
    return { topic: null, subject: prefs.subjectName ?? prefs.examName, source: "exam", reason: `A key topic for ${exam}.` };
  }
  return { topic: null, subject: null, source: "open", reason: "Tell your teacher what you'd like to get better at." };
}

export function dailyMaterial(t: DailyTopic, examName?: string | null): string {
  const what = t.topic
    ? `Today's topic: ${t.topic}${t.subject ? ` (${t.subject})` : ""}. Why: ${t.reason}`
    : t.subject
      ? `No single weak topic is known yet. Pick one important, commonly-failed topic in ${t.subject}${examName ? ` for ${examName}` : ""}, say which in your opening, and teach it.`
      : "No weak topic is known yet. In your opening, ask the student which subject and topic they want to get better at, then teach that.";
  return [
    what,
    "",
    `Run a ${DAILY_MINUTES}-minute class in four parts, and say when you move between them:`,
    "1. Open (about 1 minute): greet the student, say today's topic and why, and ask one quick question to see what they already know.",
    "2. Teach (about 7 minutes): explain the core idea step by step on the board, with a worked example, checking understanding as you go.",
    "3. Quiz (about 5 minutes): ask 3 short questions, one at a time, getting a little harder. Wait for each answer and react to it.",
    '4. Summary (about 1 minute): recap the 2–3 things to remember, say how they did on the quiz, then end with {"next":"end","summary":"…"}.',
  ].join("\n");
}

/** Has today's daily class already been counted? */
export async function dailyDoneToday(userId: string, tz: string | null | undefined, now = new Date()): Promise<boolean> {
  const row = await prisma.userActivityEvent
    .findFirst({
      where: { userId, eventType: ActivityEventType.LEARNING_SESSION_COMPLETED, entityId: `teacher-daily:${localDate(now, tz)}` },
      select: { id: true },
    })
    .catch(() => null);
  return Boolean(row);
}

/**
 * Count a finished daily class: study time, the activity event and the streak.
 * Once per local day (the event's entityId is the day); never throws.
 */
export async function completeDailyClass(
  user: { id: string; email: string; timezone?: string | null },
  input: { sessionId: string; usedSeconds: number; topic: string | null },
  now = new Date(),
): Promise<{ counted: boolean; streak: number | null }> {
  if (input.usedSeconds < DAILY_MIN_SECONDS) return { counted: false, streak: null };
  const entityId = `teacher-daily:${localDate(now, user.timezone)}`;
  try {
    const existing = await prisma.userActivityEvent.findFirst({
      where: { userId: user.id, eventType: ActivityEventType.LEARNING_SESSION_COMPLETED, entityId },
      select: { id: true },
    });
    if (existing) return { counted: false, streak: null };
    await prisma.userActivityEvent.create({
      data: {
        userId: user.id,
        eventType: ActivityEventType.LEARNING_SESSION_COMPLETED,
        entityId,
        entityType: "session",
        metadata: { source: "ai_teacher_daily", sessionId: input.sessionId, minutes: Math.round(input.usedSeconds / 60), ...(input.topic ? { topic: input.topic } : {}) },
      },
    });
    await prisma.userProgress.upsert({
      where: { userId: user.id },
      create: { ...newUserProgressCreate(user.id, user.email, user.timezone), totalStudyTime: BigInt(input.usedSeconds) },
      update: { totalStudyTime: { increment: BigInt(input.usedSeconds) } },
    });
    const { result } = await applyStreakAdvanceOnActivity(user.id, now);
    return { counted: true, streak: result.newStreak };
  } catch (err) {
    logger.warn("teacher", `daily class completion failed: ${err instanceof Error ? err.message : err}`);
    return { counted: false, streak: null };
  }
}
