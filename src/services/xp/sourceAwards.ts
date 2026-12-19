/**
 * Awards for the sources that are not a quiz or a lesson: live quizzes,
 * courses, certificates, assignments. Each is idempotent through awardXp's
 * ledger key and never throws into its caller.
 */
import prisma from "@/config/db/prisma";
import { XP_ECONOMY } from "@/config/xpEconomy";
import { localDayStartUtc } from "@/utils/streakEngine";
import { awardXpSafe, XpAwardResult } from "@/services/xp/awardXp";

/** Creating a live quiz: once per session, at most `liveQuizCreatePerDay` per local day. */
export async function liveQuizCreateAward(userId: string, sessionCode: string, now: Date = new Date()): Promise<XpAwardResult | null> {
  try {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { timezone: true } });
    const paidToday = await prisma.xpEvent.count({
      where: { userId, source: "live_quiz", sourceId: { startsWith: "create-" }, createdAt: { gte: dayStartInstant(now, user?.timezone ?? null) } },
    });
    if (paidToday >= XP_ECONOMY.liveQuizCreatePerDay) return null;
  } catch {
    return null;
  }
  return awardXpSafe({ userId, source: "live_quiz_create", sourceId: `create-${sessionCode}`, meta: { sessionCode } }, { now });
}

/**
 * Joining someone else's live quiz: once per session, at most
 * `liveQuizJoinPerDay` per local day, and through the daily soft cap (a host
 * plus alt accounts could otherwise farm +25 per join without limit).
 */
export async function liveQuizJoinAward(userId: string, sessionCode: string, now: Date = new Date()): Promise<XpAwardResult | null> {
  try {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { timezone: true } });
    const paidToday = await prisma.xpEvent.count({
      where: { userId, source: "live_quiz", sourceId: { startsWith: "join-" }, createdAt: { gte: dayStartInstant(now, user?.timezone ?? null) } },
    });
    if (paidToday >= XP_ECONOMY.liveQuizJoinPerDay) return null;
  } catch {
    return null;
  }
  return awardXpSafe({ userId, source: "live_quiz_join", sourceId: `join-${sessionCode}`, meta: { sessionCode } }, { now });
}

/** The real instant the user's local day started (UTC ± their offset). */
export function dayStartInstant(now: Date, timezone: string | null): Date {
  const key = localDayStartUtc(now, timezone); // local date as UTC midnight
  const tz = timezone || "UTC";
  try {
    // Offset = (wall clock in tz) − (UTC wall clock) at `now`.
    const local = new Date(now.toLocaleString("en-US", { timeZone: tz }));
    const utc = new Date(now.toLocaleString("en-US", { timeZone: "UTC" }));
    return new Date(key.getTime() - (local.getTime() - utc.getTime()));
  } catch {
    return key;
  }
}

/** Rank participants the way the live results push does: score desc, then faster time. */
export function liveQuizTop3(participants: Array<Record<string, unknown>>): Array<{ userId: string; place: number }> {
  const parsed = participants
    .map((p) => {
      try {
        return (typeof p === "string" ? JSON.parse(p) : p) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .filter((p): p is Record<string, unknown> => Boolean(p) && p!.completedAt != null);
  if (parsed.length < XP_ECONOMY.liveQuizMinPlayers) return [];
  const ranked = [...parsed].sort(
    (a, b) =>
      Number(b.score ?? 0) - Number(a.score ?? 0) ||
      Number(a.timeSpent ?? Number.MAX_SAFE_INTEGER) - Number(b.timeSpent ?? Number.MAX_SAFE_INTEGER)
  );
  const out: Array<{ userId: string; place: number }> = [];
  ranked.slice(0, 3).forEach((p, i) => {
    // Guests have no account to pay.
    if (typeof p.userId === "string" && /^[0-9a-f]{24}$/i.test(p.userId)) out.push({ userId: p.userId, place: i + 1 });
  });
  return out;
}

/** Top-3 finish when the host closes the session. */
export async function awardLiveQuizPlacements(sessionCode: string, participants: Array<Record<string, unknown>>): Promise<void> {
  for (const { userId, place } of liveQuizTop3(participants)) {
    const baseXp = XP_ECONOMY.liveQuizTop3[place] ?? 0;
    if (baseXp <= 0) continue;
    await awardXpSafe({ userId, source: "live_quiz_top3", sourceId: `top3-${sessionCode}`, baseXp, meta: { sessionCode, place } });
  }
}

/**
 * Why finishing this course pays nothing yet, or null when it pays. The
 * lessons are client-reported, so on top of "every lesson done" (checked by
 * the caller) the course must have existed for `courseCompleteMinSecondsPerLesson`
 * per lesson (a course created and "finished" in seconds paid +150 flat), and
 * at most `courseCompletePerDay` completions pay per local day. A withheld
 * award is not lost: completing again later pays once (same ledger key).
 */
export async function courseCompleteWithheld(
  userId: string,
  course: { createdAt: Date | string | null | undefined },
  lessonsTotal: number,
  now: Date = new Date()
): Promise<null | { reason: "NO_LESSONS" | "TOO_SOON" | "DAILY_LIMIT"; retryAfterSeconds?: number }> {
  if (!(lessonsTotal > 0)) return { reason: "NO_LESSONS" };
  const created = course.createdAt ? new Date(course.createdAt).getTime() : NaN;
  const minMs = lessonsTotal * XP_ECONOMY.courseCompleteMinSecondsPerLesson * 1000;
  if (Number.isFinite(created) && now.getTime() - created < minMs) {
    return { reason: "TOO_SOON", retryAfterSeconds: Math.ceil((created + minMs - now.getTime()) / 1000) };
  }
  try {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { timezone: true } });
    const paidToday = await prisma.xpEvent.count({
      where: { userId, source: "course_complete", createdAt: { gte: dayStartInstant(now, user?.timezone ?? null) } },
    });
    if (paidToday >= XP_ECONOMY.courseCompletePerDay) return { reason: "DAILY_LIMIT" };
  } catch {
    return { reason: "DAILY_LIMIT" };
  }
  return null;
}

export const courseCompleteAward = (userId: string, courseId: string) =>
  awardXpSafe({ userId, source: "course_complete", sourceId: `course-${courseId}`, meta: { courseId } });

export const certificateAward = (userId: string, certificateId: string, courseId?: string | null) =>
  awardXpSafe({ userId, source: "certificate", sourceId: `certificate-${certificateId}`, meta: { certificateId, courseId: courseId ?? null } });

export const assignmentSubmitAward = (userId: string, assignmentId: string, late: boolean) =>
  awardXpSafe({ userId, source: "assignment_submit", sourceId: `submit-${assignmentId}`, meta: { assignmentId, late } });

/** `scorePct` 0–100 scales the grade award through the accuracy factor. */
export const assignmentGradeAward = (userId: string, assignmentId: string, scorePct: number | null | undefined) =>
  awardXpSafe({
    userId,
    source: "assignment_grade",
    sourceId: `grade-${assignmentId}`,
    accuracy: typeof scorePct === "number" && Number.isFinite(scorePct) ? scorePct : undefined,
    meta: { assignmentId, scorePct: scorePct ?? null },
  });
