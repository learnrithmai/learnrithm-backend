/**
 * Jerry's Path — weekly pass + cron (plan §3, §8).
 *
 * `runWeeklyAgentPathPass` is the Monday-5pm-WAT pass: pick students → per
 * student: buildDossier → planForStudent → applyPlan → deliverBrief. Every
 * step is failure-isolated per student — one student's error never stops the
 * run (same invariant as the Jerry reminder loop).
 *
 * Division of labour with the sibling modules (their contracts own these):
 *  - planForStudent returns { plan, model } and THROWS PlannerError when both
 *    validation attempts fail — this scheduler logs and moves on, never
 *    fabricating a plan.
 *  - applyPlan(userId, plan, { shadow }) applies the plan AND writes the
 *    AgentDecisionLog row (every branch, shadow included) — the audit step of
 *    the pipeline lives there, not here.
 *  - The executor never touches lastRunAt, so THIS module owns the weekly
 *    bookkeeping: markRan() stamps it, and the once-per-agent-week guard below
 *    reads it.
 *
 * Shadow mode (§8): when `AGENT_PATH_SHADOW` is not exactly "false" (or the
 * caller passes shadow:true), the plan is logged by the executor but never
 * applied, delivered, or stamped — the rollout default so the first weeks can
 * be eyeballed from AgentDecisionLog before anything touches a student.
 *
 * Caps / idempotency (§6.4): the cron cohort is capped at 200 students per run
 * (same cap pattern as the Jerry reminder scheduler). Manual runs that pass
 * explicit `userIds` (debug route) bypass ONLY the weekly guard — the
 * paused/dismissed gate always applies.
 *
 * Outcome-note seeds: at the start of each student's pass, the PREVIOUS week's
 * decision log gets its outcomeNote filled with what this week's dossier says
 * happened (quiz scores, missed topics, tutor sessions) — the schema comment
 * "filled next week: what quiz results said".
 */
import prisma from '@/config/db/prisma';
import cron from 'node-cron';
import { buildDossier } from './dossier';
import { planForStudent } from './planner';
import { applyPlan } from './executor';
import { deliverBrief } from './comms';
import logger from '@/utils/chalkLogger';
import type { PathRunOutcome } from './types';

const TAG = 'AgentPath';

/** Students per weekly pass — mirrors the Jerry reminder scheduler's take:200. */
export const AGENT_PATH_RUN_CAP = 200;

/** Monday 17:00 Africa/Lagos, pinned explicitly (decision locked 2026-10-10). */
export const AGENT_PATH_CRON = '0 17 * * 1';
export const AGENT_PATH_TIMEZONE = 'Africa/Lagos';

/** Deliberate pacing between students — the pass is AI-heavy; a soft stagger
 *  keeps us clear of rate limits without the Jerry email batch's 1.5-5s. */
const PACING_MS = 250 + Math.random() * 500;

export interface AgentPathStats {
  processed: number; // students the pass attempted
  planned: number; // produced a valid plan (shadow counts here too)
  applied: number; // plan applied to a live Path course (never in shadow)
  delivered: number; // at least one channel went out (push or email)
  skipped: number; // paused/dismissed or already-ran-this-week
  errors: number; // per-student failures (isolated)
}

export interface WeeklyPassOptions {
  /** Explicit students (debug route / tests) — bypasses ONLY the weekly guard. */
  userIds?: string[];
  /** Overrides AGENT_PATH_SHADOW when provided. */
  shadow?: boolean;
}

const WEEK_MS = 7 * 86_400_000;

/**
 * Rollout §8: shadow-first. Default TRUE — the agent must be explicitly turned
 * live per environment with AGENT_PATH_SHADOW=false (fail-safe).
 */
export function isShadowMode(explicit?: boolean): boolean {
  if (typeof explicit === 'boolean') return explicit;
  return (process.env.AGENT_PATH_SHADOW ?? 'true').toLowerCase() !== 'false';
}

async function selectStudents(): Promise<string[]> {
  // Priority order (§1: the agent must reach brand-new students too):
  //   1. Active users with NO AgentPathCourse yet — newest first (new signups
  //      get their auto-created Path before older untouched users).
  //   2. Existing active paths by LEAST-RECENTLY-RUN, so coverage rotates
  //      across the base instead of pinning one cohort forever (the old
  //      oldest-200 pick permanently starved new students).
  // User ↔ AgentPathCourse are linked by plain userId strings, not Prisma
  // relations, so the cross-filter happens in JS (one row per student — cheap
  // at this scale).
  const candidates = await prisma.user.findMany({
    where: { archived: { not: true } },
    select: { id: true },
    orderBy: { createdAt: 'desc' },
  });
  const paths = await prisma.agentPathCourse.findMany({
    select: { userId: true, status: true, lastRunAt: true },
  });
  const pathByUser = new Map(paths.map((p) => [p.userId, p]));

  const neverReached: string[] = [];
  const reached: { userId: string; lastRunAt: Date | null }[] = [];
  for (const u of candidates) {
    const p = pathByUser.get(u.id);
    if (!p) neverReached.push(u.id);
    else if (p.status === 'active') reached.push({ userId: u.id, lastRunAt: p.lastRunAt });
  }
  reached.sort((a, b) => (a.lastRunAt?.getTime() ?? 0) - (b.lastRunAt?.getTime() ?? 0));

  return [...neverReached, ...reached.map((r) => r.userId)].slice(0, AGENT_PATH_RUN_CAP);
}

/**
 * Fill last week's decision log with what THIS week's dossier observed — the
 * compounding input the next plan reads. Never throws.
 */
export async function seedOutcomeNote(userId: string, dossier: Awaited<ReturnType<typeof buildDossier>>): Promise<void> {
  try {
    const previous = await prisma.agentDecisionLog.findFirst({
      where: { userId, outcomeNote: null },
      orderBy: { createdAt: 'desc' },
    });
    if (!previous) return; // first run — nothing to seed
    if (dossier.quizEvents.length === 0 && dossier.tutorSessions.length === 0) return; // nothing observed yet

    const parts: string[] = [];
    if (dossier.quizEvents.length > 0) {
      const withTotal = dossier.quizEvents.filter((q) => q.total > 0);
      const avg = withTotal.length
        ? Math.round(withTotal.reduce((s, q) => s + (q.score / q.total) * 100, 0) / withTotal.length)
        : null;
      const missedTopics = Array.from(new Set(dossier.quizEvents.map((q) => q.topic)));
      parts.push(
        `${dossier.quizEvents.length} quiz(es) since last run${avg !== null ? ` — avg score ${avg}%` : ''}.` +
          (missedTopics.length ? ` Missed topics: ${missedTopics.join(', ')}.` : '')
      );
    }
    if (dossier.tutorSessions.length > 0) {
      parts.push(`${dossier.tutorSessions.length} tutor session(s).`);
    }
    await prisma.agentDecisionLog.update({
      where: { id: previous.id },
      data: { outcomeNote: parts.join(' ') },
    });
  } catch (err) {
    logger.warn(TAG, `outcome-note seed failed for ${userId}: ${err instanceof Error ? err.message : err}`);
  }
}

/**
 * Stamp the run. The executor creates/moves the mapping row but leaves
 * lastRunAt alone (its upsert comment says so) — the weekly-guard source of
 * truth is written here, after a successful live apply.
 */
async function markRan(userId: string, courseId: string): Promise<void> {
  if (!courseId) {
    // Applied but produced no course (e.g. every lesson dropped by the judge)
    // — record the run without touching the mapping row's courseId.
    await prisma.agentPathCourse.updateMany({ where: { userId }, data: { lastRunAt: new Date() } });
    return;
  }
  await prisma.agentPathCourse.upsert({
    where: { userId },
    update: { lastRunAt: new Date() },
    create: { userId, courseId, lastRunAt: new Date(), status: 'active' },
  });
}

/** One student, fully isolated. 'ran' = applied (live mode); shadow runs
 *  produce 'planned' only. deliveredAny drives the run stats. */
async function runForStudent(
  userId: string,
  shadow: boolean
): Promise<{ result: 'ran' | 'planned'; deliveredAny: boolean }> {
  const dossier = await buildDossier(userId);
  await seedOutcomeNote(userId, dossier);
  // seedOutcomeNote fills LAST week's log with what this week's dossier
  // observed — but `dossier.lastWeekSnapshot` was captured BEFORE that write,
  // so the outcome note never reached the model (month-simulation bug #2).
  // Refresh the snapshot from the now-updated log before planning.
  if (dossier.lastWeekSnapshot) {
    const refreshed = await prisma.agentDecisionLog.findFirst({
      where: { userId },
      orderBy: { weekOf: 'desc' },
      select: { outcomeNote: true },
    });
    if (refreshed?.outcomeNote) dossier.lastWeekSnapshot.outcomeNote = refreshed.outcomeNote;
  }
  const { plan } = await planForStudent(dossier);

  // Shadow included: the executor logs the plan (AgentDecisionLog) in every
  // branch and performs zero writes when shadow=true.
  const execution = await applyPlan(userId, plan, { shadow });

  const outcome: PathRunOutcome = {
    userId,
    ranAt: new Date().toISOString(),
    plan,
    // null in shadow — the stub ExecutionResult the executor returns must not
    // leak a courseId:"" into delivery.
    execution: shadow ? null : execution,
    delivered: { push: false, email: false },
  };

  if (shadow) return { result: 'planned', deliveredAny: false };

  await markRan(userId, execution.courseId);
  outcome.delivered = await deliverBrief(userId, outcome);
  return { result: 'ran', deliveredAny: outcome.delivered.push || outcome.delivered.email };
}

/**
 * The weekly agent pass. Never throws — the cron callback just logs the stats.
 */
export async function runWeeklyAgentPathPass(opts: WeeklyPassOptions = {}): Promise<AgentPathStats> {
  const shadow = isShadowMode(opts.shadow);
  const stats: AgentPathStats = { processed: 0, planned: 0, applied: 0, delivered: 0, skipped: 0, errors: 0 };
  const userIds = opts.userIds ?? (await selectStudents());

  for (let i = 0; i < userIds.length; i++) {
    const userId = userIds[i];
    if (i > 0) await new Promise((r) => setTimeout(r, PACING_MS));
    try {
      stats.processed++;

      const path = await prisma.agentPathCourse.findUnique({
        where: { userId },
        select: { status: true, lastRunAt: true },
      });
      // Status gate ALWAYS applies: paused/dismissed students get no rebuilds
      // and hear nothing (§11.3) — on cohort runs and manual runs alike.
      if (path && (path.status === 'paused' || path.status === 'dismissed')) {
        stats.skipped++;
        continue;
      }
      // Weekly guard (cohort runs only): at most once per student per agent
      // week (§6.4), with a small tolerance for clock skew.
      if (!opts.userIds && path?.lastRunAt && Date.now() - path.lastRunAt.getTime() < WEEK_MS - 12 * 3_600_000) {
        stats.skipped++;
        continue;
      }

      const { result, deliveredAny } = await runForStudent(userId, shadow);
      stats.planned++;
      if (result === 'ran') {
        stats.applied++;
        if (deliveredAny) stats.delivered++;
      }
    } catch (err) {
      // Per-student isolation: log and move on — the run never dies mid-cohort.
      stats.errors++;
      logger.error(TAG, `pass failed for ${userId}: ${err instanceof Error ? err.message : err}`);
    }
  }

  logger.info(TAG, `weekly pass complete: ${JSON.stringify({ ...stats, shadow })}`);
  return stats;
}

// ─── Cron registration (server.ts calls this once at boot) ──────────────────

let registered = false;
export function initAgentPathScheduler(): void {
  if (registered) {
    logger.info(TAG, 'already registered — skipping');
    return;
  }
  registered = true;
  // Monday 17:00 WAT — Africa/Lagos pinned explicitly (it has no DST, but the
  // pin makes the intent explicit regardless of the host container's TZ).
  cron.schedule(
    AGENT_PATH_CRON,
    async () => {
      try {
        const stats = await runWeeklyAgentPathPass();
        logger.info(TAG, `cron tick complete: ${JSON.stringify(stats)}`);
      } catch (err) {
        logger.error(TAG, `cron tick failed: ${err instanceof Error ? err.message : err}`);
      }
    },
    { timezone: AGENT_PATH_TIMEZONE }
  );
  logger.info(TAG, `scheduler registered (${AGENT_PATH_CRON} ${AGENT_PATH_TIMEZONE} — Mondays 5pm WAT)`);
}
