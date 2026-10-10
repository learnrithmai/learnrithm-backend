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
import logger from '@/utils/chalkLogger';

export const DAILY_GENERATOR_CONFIG = {
  PAGE_SIZE: 500,              // users fetched per page when walking the whole base
  BATCH_CONCURRENCY: 5,        // process N students concurrently
  MAX_ACTIVE_ASSIGNMENTS: 10,  // load cap — skip students above this many active
} as const;

export interface DailyStats {
  processed: number;
  generated: number;
  skipped: number;
  errors: number;
}

/**
 * Process ALL active (non-archived) students — the scheduler fires once daily
 * at 15:00 WAT (14:00 UTC), so no per-user-TZ hour window is needed anymore.
 * Walks the user base in cursor pages (no take-cap: the previous first-1000
 * limit silently excluded everyone beyond it). Idempotency per (user, day)
 * makes page retries / overlapping runs safe.
 */
export async function runDailyAssignmentGenerationForCohort(_now: Date = new Date()): Promise<DailyStats> {
  const totals: DailyStats = { processed: 0, generated: 0, skipped: 0, errors: 0 };
  let cursor: string | undefined;
  for (;;) {
    const users = await prisma.user.findMany({
      where: { archived: { not: true } },
      select: { id: true },
      orderBy: { id: 'asc' },
      take: DAILY_GENERATOR_CONFIG.PAGE_SIZE,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
    });
    if (users.length === 0) break;
    cursor = users[users.length - 1].id;
    const pageStats = await runForUsers(users.map((u) => u.id));
    totals.processed += pageStats.processed;
    totals.generated += pageStats.generated;
    totals.skipped += pageStats.skipped;
    totals.errors += pageStats.errors;
  }
  if (totals.processed > 0 && totals.generated === 0) {
    // The engine's failure modes are silent by design (null plan / null LLM
    // result → skipped). A full day producing ZERO assignments is almost
    // always "no mastery history" or "LLM failing" — surface it loudly.
    logger.warning(
      'DailyAssignments',
      `daily run generated 0 assignments for ${totals.processed} students — likely no mastery history or LLM failure; check OPENAI_API_KEY and mastery ingestion`,
    );
  }
  return totals;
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
