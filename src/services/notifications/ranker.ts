/**
 * services/notifications/ranker.ts
 *
 * Rule-based candidate ranker (spec Phase 16/52).
 *
 * This is a CONTEXT-AWARE ranker, not a fixed-priority sort: every candidate
 * starts from its own base `priority`, then we adjust that score up/down using
 * signals from `NotificationContext`. The result is a ranked, length-capped
 * list ready for the scheduler.
 *
 * Pure & side-effect free (no prisma / axios / IO) → fully unit-testable via
 * `scoreCandidate`.
 *
 * Scoring rubric (applied in `scoreCandidate`):
 *   base                              = candidate.priority
 *   +3  STREAK_AT_RISK late-day big streak
 *        (reason === STREAK_AT_RISK AND ctx.currentStreak >= 7
 *         AND ctx.localHour >= 18)            — "last chance" urgency boost
 *   +2  milestone
 *        (reason === STREAK_MILESTONE)
 *   +1  references unfinished active work
 *        (candidate.entityType === 'course' | 'quiz')
 *   -2  repetition / reason fatigue
 *        (candidate.reason appears in ctx.recentNotificationReasons)
 *   -1  daily fatigue
 *        (ctx.notificationsToday >= 2)
 *
 * Ordering (`rank`):
 *   desc by score → tie-break: higher base priority → earlier scheduledFor.
 *
 * Cap: returned list is truncated to
 *   `Math.max(1, ctx.prefs.maxPerDay - ctx.notificationsToday)`
 * so the engine never plans more than the user's remaining daily budget
 * (always at least 1, so a non-empty input never yields an empty plan when
 * any budget remains).
 */
import { NotificationReason } from '@/notifications/constants';
import type {
  NotificationCandidate,
  NotificationContext,
  NotificationRanker,
  RankedCandidate
} from '@/notifications/types';

/**
 * Pure per-candidate score (exported for direct unit testing).
 * Documented rubric lives at the top of this file.
 */
export function scoreCandidate(
  candidate: NotificationCandidate,
  ctx: NotificationContext
): number {
  let score = candidate.priority;

  // +3 — late-day streak-at-risk with a meaningful streak.
  if (
    candidate.reason === NotificationReason.STREAK_AT_RISK &&
    ctx.currentStreak >= 7 &&
    ctx.localHour >= 18
  ) {
    score += 3;
  }

  // +2 — milestone (explicit streak-milestone notification).
  if (candidate.reason === NotificationReason.STREAK_MILESTONE) {
    score += 2;
  }

  // +1 — references unfinished active work the learner can resume.
  if (candidate.entityType === 'course' || candidate.entityType === 'quiz') {
    score += 1;
  }

  // -2 — repetition: same reason was shown recently → fatigue / novelty hit.
  if (ctx.recentNotificationReasons.includes(candidate.reason)) {
    score -= 2;
  }

  // -1 — daily volume fatigue.
  if (ctx.notificationsToday >= 2) {
    score -= 1;
  }

  return score;
}

/**
 * Context-aware rule-based ranker. Implements `NotificationRanker` so a future
 * bandit / ML ranker (spec Phase 26) can be dropped in behind the same iface.
 */
export class RuleBasedRanker implements NotificationRanker {
  rank(
    candidates: NotificationCandidate[],
    ctx: NotificationContext
  ): RankedCandidate[] {
    const ranked: RankedCandidate[] = candidates.map((c) => ({
      ...c,
      score: scoreCandidate(c, ctx)
    }));

    // desc by score → higher base priority → earlier scheduledFor.
    ranked.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (b.priority !== a.priority) return b.priority - a.priority;
      return a.scheduledFor.getTime() - b.scheduledFor.getTime();
    });

    // Never plan more than the user's remaining daily budget (min 1).
    const cap = Math.max(1, ctx.prefs.maxPerDay - ctx.notificationsToday);
    return ranked.slice(0, cap);
  }
}

/** Default singleton ranker instance. */
export const defaultRanker = new RuleBasedRanker();
