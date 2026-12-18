/**
 * services/notifications/comebackRules.ts
 *
 * "Bring them back" re-engagement rules, run as ONE engine generator
 * (`comebackCandidate`) so a user gets at most one of these per local day.
 *
 * Shared gates (all rules):
 *  - local send window 09:00–21:00 (default quiet hours 22–08 always respected)
 *  - skipped if the user was active in the last 2h
 *  - skipped if any re-engagement push already went out today (local day)
 *  - stop after 14 days of no learning, except one "we miss you" at day 30
 *  - the engine still applies prefs (reengagement / courseReminders flags),
 *    the daily cap and min spacing on top.
 *
 * Rules, in priority order:
 *  1. Weekly recap — Sunday ≥18:00 local. Real XpEvent stats for the last
 *     7 days; nothing happened → a "fresh week" nudge at most every 14 days.
 *  2. Leaderboard — someone passed the user on the weekly XP ranking
 *     (same XpEvent aggregation as GET /leaderboard?scope=weekly), ≤2/week.
 *  3. Continue course — unfinished UserCourse idle ≥2 days, ≤1 per course
 *     per 3 days, at/after the user's usual hour.
 *  4. Close to next level — within 15% of the next level (derived from
 *     UserProgress.currentXp via levelFromXp), not learned today, at/after
 *     the user's usual hour.
 *
 * (A "free credits back" rule was not built: free-tier limits are lifetime
 * caps — 5 courses / 100 quiz questions — with no daily reset to announce.)
 */
import prisma from '@/config/db/prisma';
import {
  NotificationReason,
  NotificationStatus,
  REENGAGEMENT_GROUP_REASONS
} from '@/notifications/constants';
import type {
  NotificationCandidate,
  NotificationContext,
  TemplateVars
} from '@/notifications/types';
import { COMEBACK_TEMPLATES } from '@/notifications/templates/comeback';
import { pickVariant } from '@/notifications/templates/select';
import { localDayString, localDayStartUtc } from '@/utils/streakEngine';
import { levelFromXp } from '@/utils/xpLeveling';
import { NON_XP_LEDGER_SOURCES } from '@/config/xpEconomy';
import { leagueWeekKey, unlockAtLevel } from '@/services/xp/xpMath';
import { XP_COLLECTIONS, xpFindOne } from '@/services/xp/xpStore';

/** In a weekly league cohort this week? Then the league pushes (real names, real gaps) own "passed you". */
async function inLeagueThisWeek(userId: string, now: Date): Promise<boolean> {
  try {
    const m = await xpFindOne<{ cohortId?: string | null }>(XP_COLLECTIONS.leagueMembers, { _id: `${leagueWeekKey(now)}:${userId}` });
    return Boolean(m?.cohortId);
  } catch {
    return false;
  }
}

const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;

export const COMEBACK_CONFIG = {
  windowStartHour: 9,
  windowEndHour: 21, // exclusive
  recentActivityHours: 2,
  stopAfterInactiveDays: 14,
  weMissYouDay: 30,
  weMissYouGraceDays: 3, // fire on the first eligible tick in days 30–33
  courseMinIdleDays: 2,
  courseRepeatDays: 3,
  levelClosePct: 0.15,
  recapLocalHour: 18,
  freshWeekRepeatDays: 14,
  leaderboardMaxPerWeek: 2,
  defaultUsualHour: 18
} as const;

const SENT_STATUSES = [
  NotificationStatus.SENT,
  NotificationStatus.DELIVERED,
  NotificationStatus.OPENED,
  NotificationStatus.CONVERTED
];

// ─── helpers ─────────────────────────────────────────────────────────────────

function build(
  reason: NotificationReason,
  ctx: NotificationContext,
  vars: TemplateVars,
  opts: { entityId?: string; entityType?: string; deepLink: string }
): NotificationCandidate | undefined {
  const entry = COMEBACK_TEMPLATES.find((e) => e.reason === reason);
  if (!entry) return undefined;
  const { templateId, rendered } = pickVariant(entry, [], vars, {
    userId: ctx.userId,
    localDate: ctx.localDate
  });
  if (!rendered.title) return undefined;
  return {
    type: entry.type,
    reason: entry.reason,
    priority: entry.priority,
    title: rendered.title,
    body: rendered.body,
    scheduledFor: ctx.now,
    deepLink: opts.deepLink,
    entityId: opts.entityId,
    entityType: opts.entityType,
    templateId
  };
}

/** Whole local days since the last learning day (0 when unknown / today). */
export function daysInactive(ctx: NotificationContext): number {
  if (!ctx.lastLearningAt) return 0;
  const last = localDayString(ctx.lastLearningAt, ctx.timezone);
  const a = Date.parse(`${last}T00:00:00Z`);
  const b = Date.parse(`${ctx.localDate}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.max(0, Math.round((b - a) / MS_PER_DAY));
}

/** The user's usual learning hour, clamped into the send window. */
function usualHour(ctx: NotificationContext): number {
  const h = ctx.preferredLearningHour ?? COMEBACK_CONFIG.defaultUsualHour;
  return Math.min(COMEBACK_CONFIG.windowEndHour - 1, Math.max(COMEBACK_CONFIG.windowStartHour, h));
}

function inSendWindow(ctx: NotificationContext): boolean {
  return ctx.localHour >= COMEBACK_CONFIG.windowStartHour && ctx.localHour < COMEBACK_CONFIG.windowEndHour;
}

function learnedToday(ctx: NotificationContext): boolean {
  return !!ctx.lastLearningAt && localDayString(ctx.lastLearningAt, ctx.timezone) === ctx.localDate;
}

/** Start of the current ISO week (Monday 00:00 UTC) — matches the leaderboard. */
export function startOfWeekUtc(now: Date): Date {
  const day = now.getUTCDay();
  const diff = day === 0 ? 6 : day - 1;
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - diff));
}

/** Any app activity (learning, activity event, device check-in) in the last 2h. */
export async function wasRecentlyActive(ctx: NotificationContext): Promise<boolean> {
  const since = new Date(ctx.now.getTime() - COMEBACK_CONFIG.recentActivityHours * MS_PER_HOUR);
  if (ctx.lastLearningAt && ctx.lastLearningAt >= since) return true;
  const [event, device] = await Promise.all([
    prisma.userActivityEvent.findFirst({
      where: { userId: ctx.userId, occurredAt: { gte: since } },
      select: { id: true }
    }),
    prisma.device.findFirst({
      where: { userId: ctx.userId, lastSeenAt: { gte: since } },
      select: { id: true }
    })
  ]);
  return !!event || !!device;
}

async function countSent(
  userId: string,
  reasons: string[],
  since: Date,
  entityId?: string
): Promise<number> {
  return prisma.notificationLog.count({
    where: {
      userId,
      reason: { in: reasons },
      status: { in: SENT_STATUSES },
      createdAt: { gte: since },
      ...(entityId ? { entityId } : {})
    }
  });
}

// ─── rules ───────────────────────────────────────────────────────────────────

export async function weeklyRecapRule(ctx: NotificationContext): Promise<NotificationCandidate | undefined> {
  const isSunday = new Date(`${ctx.localDate}T00:00:00Z`).getUTCDay() === 0;
  if (!isSunday || ctx.localHour < COMEBACK_CONFIG.recapLocalHour) return undefined;

  const since = new Date(ctx.now.getTime() - 7 * MS_PER_DAY);
  const rows = await prisma.xpEvent.groupBy({
    by: ['source'],
    where: { userId: ctx.userId, createdAt: { gte: since }, amount: { gt: 0 }, source: { notIn: NON_XP_LEDGER_SOURCES } },
    _sum: { amount: true },
    _count: { _all: true }
  });
  let xp = 0;
  let lessons = 0;
  let quizzes = 0;
  for (const r of rows) {
    xp += Number(r._sum?.amount ?? 0);
    if (r.source === 'lesson') lessons += r._count?._all ?? 0;
    if (r.source === 'quiz') quizzes += r._count?._all ?? 0;
  }

  if (xp <= 0 && lessons === 0 && quizzes === 0) {
    const recent = await countSent(
      ctx.userId,
      [NotificationReason.COMEBACK_FRESH_WEEK],
      new Date(ctx.now.getTime() - (COMEBACK_CONFIG.freshWeekRepeatDays - 1) * MS_PER_DAY)
    );
    if (recent > 0) return undefined;
    // The league's Monday "New week" push says the same thing with last week's
    // real result: one of the two per week, not both.
    const leagueNewWeek = await countSent(ctx.userId, [NotificationReason.LEAGUE_NEW_WEEK], new Date(ctx.now.getTime() - 6 * MS_PER_DAY));
    if (leagueNewWeek > 0) return undefined;
    return build(NotificationReason.COMEBACK_FRESH_WEEK, ctx, {}, { deepLink: 'learnrithm://dashboard' });
  }

  return build(
    NotificationReason.COMEBACK_WEEKLY_RECAP,
    ctx,
    { lessonsThisWeek: lessons, quizzesThisWeek: quizzes, xpThisWeek: xp, streak: ctx.currentStreak },
    { deepLink: 'learnrithm://dashboard' }
  );
}

export async function leaderboardRule(ctx: NotificationContext): Promise<NotificationCandidate | undefined> {
  const weekStart = startOfWeekUtc(ctx.now);
  const reason = NotificationReason.COMEBACK_LEADERBOARD_PASSED;
  if ((await countSent(ctx.userId, [reason], weekStart)) >= COMEBACK_CONFIG.leaderboardMaxPerWeek) {
    return undefined;
  }

  const mine = await prisma.xpEvent.aggregate({
    where: { userId: ctx.userId, createdAt: { gte: weekStart }, amount: { gt: 0 }, source: { notIn: NON_XP_LEDGER_SOURCES } },
    _sum: { amount: true }
  });
  const myXp = Number(mine._sum?.amount ?? 0);
  if (myXp <= 0) return undefined; // not on this week's board
  // Replaced by LEAGUE_PASSED / LEAGUE_OUT_OF_PROMOTION for league members.
  if (await inLeagueThisWeek(ctx.userId, ctx.now)) return undefined;

  // Only look at passes since the last check-point (≤24h, never before the week).
  const lastNotice = await prisma.notificationLog.findFirst({
    where: { userId: ctx.userId, reason, status: { in: SENT_STATUSES } },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true }
  });
  const cutoff = new Date(
    Math.max(weekStart.getTime(), ctx.now.getTime() - MS_PER_DAY, lastNotice?.createdAt?.getTime() ?? 0)
  );

  const ahead = await prisma.xpEvent.groupBy({
    by: ['userId'],
    where: { userId: { not: ctx.userId }, createdAt: { gte: weekStart }, amount: { gt: 0 }, source: { notIn: NON_XP_LEDGER_SOURCES } },
    _sum: { amount: true },
    having: { amount: { _sum: { gt: BigInt(myXp) } } },
    orderBy: { _sum: { amount: 'asc' } },
    take: 50
  });
  if (ahead.length === 0) return undefined;

  const before = await prisma.xpEvent.groupBy({
    by: ['userId'],
    where: {
      userId: { in: ahead.map((a) => a.userId) },
      createdAt: { gte: weekStart, lt: cutoff },
      amount: { gt: 0 },
      source: { notIn: NON_XP_LEDGER_SOURCES }
    },
    _sum: { amount: true }
  });
  const beforeMap = new Map(before.map((b) => [b.userId, Number(b._sum?.amount ?? 0)]));
  const passed = ahead.some((a) => (beforeMap.get(a.userId) ?? 0) <= myXp);
  if (!passed) return undefined;

  return build(reason, ctx, {}, { deepLink: 'learnrithm://dashboard' });
}

export async function continueCourseRule(ctx: NotificationContext): Promise<NotificationCandidate | undefined> {
  if (ctx.localHour < usualHour(ctx)) return undefined;
  const idleBefore = new Date(ctx.now.getTime() - COMEBACK_CONFIG.courseMinIdleDays * MS_PER_DAY);
  const courses = await prisma.userCourse.findMany({
    where: { userId: ctx.userId, completedAt: null, lastAccessed: { not: null, lte: idleBefore } },
    orderBy: { lastAccessed: 'desc' },
    take: 5,
    select: { courseId: true }
  });

  const repeatSince = new Date(ctx.now.getTime() - COMEBACK_CONFIG.courseRepeatDays * MS_PER_DAY);
  for (const uc of courses) {
    const recent = await countSent(
      ctx.userId,
      [NotificationReason.COMEBACK_COURSE, NotificationReason.COURSE_CONTINUATION],
      repeatSince,
      uc.courseId
    );
    if (recent > 0) continue;

    const [course, done] = await Promise.all([
      prisma.course.findUnique({ where: { id: uc.courseId }, select: { title: true, mainTopic: true } }),
      prisma.subtopicCompletion.count({ where: { userId: ctx.userId, courseId: uc.courseId, completed: true } })
    ]);
    if (!course) continue;
    return build(
      NotificationReason.COMEBACK_COURSE,
      ctx,
      { courseName: course.title || course.mainTopic || undefined, lessonNumber: done + 1 },
      { entityId: uc.courseId, entityType: 'course', deepLink: `learnrithm://course/${uc.courseId}` }
    );
  }
  return undefined;
}

export async function levelCloseRule(ctx: NotificationContext): Promise<NotificationCandidate | undefined> {
  if (learnedToday(ctx) || ctx.localHour < usualHour(ctx)) return undefined;
  const progress = await prisma.userProgress.findUnique({
    where: { userId: ctx.userId },
    select: { currentXp: true }
  });
  if (!progress) return undefined;
  const info = levelFromXp(Number(progress.currentXp ?? 0));
  if (info.nextLevelXp <= 0 || info.xpToNextLevel <= 0) return undefined;
  if (info.xpToNextLevel > Math.ceil(info.nextLevelXp * COMEBACK_CONFIG.levelClosePct)) return undefined;
  // A level with an unlock is announced by XP_NEAR_LEVEL ("Level n unlocks …") instead.
  if (unlockAtLevel(info.level + 1)) return undefined;
  return build(
    NotificationReason.COMEBACK_LEVEL_CLOSE,
    ctx,
    { xpToNext: info.xpToNextLevel, newLevel: info.level + 1 },
    { deepLink: 'learnrithm://dashboard' }
  );
}

async function weMissYouRule(ctx: NotificationContext): Promise<NotificationCandidate | undefined> {
  const reason = NotificationReason.COMEBACK_WE_MISS_YOU;
  const ever = await countSent(ctx.userId, [reason], new Date(ctx.now.getTime() - 60 * MS_PER_DAY));
  if (ever > 0) return undefined;
  return build(reason, ctx, {}, { deepLink: 'learnrithm://dashboard' });
}

// ─── generator ───────────────────────────────────────────────────────────────

/** Engine generator: 0..1 re-engagement candidate for this tick. Never throws upward
 *  in practice (generateCandidates isolates it anyway). */
export async function comebackCandidate(ctx: NotificationContext): Promise<NotificationCandidate | undefined> {
  if (!inSendWindow(ctx)) return undefined;

  const inactive = daysInactive(ctx);
  const dormant = inactive > COMEBACK_CONFIG.stopAfterInactiveDays;
  if (
    dormant &&
    !(inactive >= COMEBACK_CONFIG.weMissYouDay &&
      inactive <= COMEBACK_CONFIG.weMissYouDay + COMEBACK_CONFIG.weMissYouGraceDays)
  ) {
    return undefined;
  }

  if (await wasRecentlyActive(ctx)) return undefined;

  const todayStart = localDayStartUtc(ctx.now, ctx.timezone);
  if ((await countSent(ctx.userId, [...REENGAGEMENT_GROUP_REASONS], todayStart)) > 0) return undefined;

  if (dormant) return weMissYouRule(ctx);

  for (const rule of [weeklyRecapRule, leaderboardRule, continueCourseRule, levelCloseRule]) {
    try {
      const c = await rule(ctx);
      if (c) return c;
    } catch (err) {
      console.warn('[comebackRules] rule failed', rule.name, err);
    }
  }
  return undefined;
}
