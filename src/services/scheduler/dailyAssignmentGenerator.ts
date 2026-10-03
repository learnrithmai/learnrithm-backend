/**
 * Professor Jerry — daily assignment generator (sub-project 6). Runs for a cohort
 * of active students and creates one adaptive assignment each via the adaptive
 * engine. The engine is idempotent per (user, local day) — the @@unique constraint
 * is the last-line guard — so this is safe to run repeatedly and across multiple
 * instances without duplicate assignments. Load-aware: skips students who already
 * have too many active assignments.
 *
 * NOTE (MVP): 1 assignment/user/day. The spec's "2/day" needs the planner to pick
 * N distinct concepts (a small follow-up); the loop below is structured so raising
 * ASSIGNMENTS_PER_DAY just calls the engine per concept-slot.
 */
import prisma from '@/config/db/prisma';
import { generateAdaptiveAssignment } from '@/services/mastery/adaptiveEngine';
import { localHour } from '@/utils/streakEngine';
import logger from '@/utils/chalkLogger';

export const DAILY_GENERATOR_CONFIG = {
  TARGET_LOCAL_HOUR_MIN: 6,    // generate if student's local hour is 6am–10am
  TARGET_LOCAL_HOUR_MAX: 10,
  BATCH_CONCURRENCY: 5,        // process N students concurrently
  MAX_ACTIVE_ASSIGNMENTS: 10,  // load cap — skip students above this many active
  MAX_USERS_PER_TICK: 200,     // cap per hourly tick
} as const;

export interface DailyStats {
  processed: number;
  generated: number;
  skipped: number;
  errors: number;
}

/**
 * Process the cohort of users whose current local hour == TARGET_LOCAL_HOUR.
 * (Hourly tick + per-user-TZ filter spreads load and hits each user ~once/day;
 * the engine's idempotency is the safety net if a user is processed twice.)
 *
 * Users with NO stored timezone (the vast majority — the mobile client only
 * started sending it recently) fall back to the server's local timezone so
 * they still receive daily assignments instead of being silently skipped.
 */
export async function runDailyAssignmentGenerationForCohort(now: Date = new Date()): Promise<DailyStats> {
  const users = await prisma.user.findMany({
    where: { archived: { not: true } },
    select: { id: true, timezone: true },
    take: DAILY_GENERATOR_CONFIG.MAX_USERS_PER_TICK * 5,
  });
  const fallbackTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const cohort = users
    .filter((u) => {
      const h = localHour(now, u.timezone || fallbackTz);
      return h >= DAILY_GENERATOR_CONFIG.TARGET_LOCAL_HOUR_MIN && h <= DAILY_GENERATOR_CONFIG.TARGET_LOCAL_HOUR_MAX;
    })
    .slice(0, DAILY_GENERATOR_CONFIG.MAX_USERS_PER_TICK)
    .map((u) => u.id);
  return runForUsers(cohort);
}

/** Generate for an explicit set of users (scheduler tick + debug trigger). */
export async function runForUsers(userIds: string[]): Promise<DailyStats> {
  const stats: DailyStats = { processed: 0, generated: 0, skipped: 0, errors: 0 };
  for (let i = 0; i < userIds.length; i += DAILY_GENERATOR_CONFIG.BATCH_CONCURRENCY) {
    const batch = userIds.slice(i, i + DAILY_GENERATOR_CONFIG.BATCH_CONCURRENCY);
    const results = await Promise.allSettled(
      batch.map(async (userId) => {
        stats.processed++;
        // Load-awareness: don't pile onto a student already carrying many active assignments.
        const activeCount = await prisma.assignment.count({
          where: { userId, status: { in: ['assigned', 'in_progress'] } },
        });
        if (activeCount >= DAILY_GENERATOR_CONFIG.MAX_ACTIVE_ASSIGNMENTS) {
          stats.skipped++;
          return;
        }
        const result = await generateAdaptiveAssignment(userId);
        if (result?.created) stats.generated++;
        else stats.skipped++; // no history / AI failed / already generated today
      })
    );
    for (const r of results) if (r.status === 'rejected') { stats.errors++; }
  }
  logger.info(
    'DailyAssignments',
    `processed=${stats.processed} generated=${stats.generated} skipped=${stats.skipped} errors=${stats.errors}`
  );
  return stats;
}
