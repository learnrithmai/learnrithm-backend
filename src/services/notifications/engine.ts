/**
 * notifications/engine.ts
 *
 * The decision orchestrator (spec Phase 10/15/17/23/52).
 *
 * Pipeline: build context → generate candidates → filter (eligibility +
 * device + dedup) → rank → cap to the user's remaining daily quota → send +
 * track. Each stage is imported from the module that owns it; this file only
 * orchestrates.
 *
 * Hard rule: a notification must never break a learning transaction, and one
 * user's failure must never stop another's. Every public function wraps its
 * body in try/catch and returns a best-effort count — never throws.
 *
 * Owned exports: `runEngineForUser`, `runEngineBatch`.
 */
import { buildNotificationContext } from '@/services/notifications/learnerProfile';
import { generateCandidates } from '@/services/notifications/candidates';
import {
  checkEligibility,
  hasValidDevice,
  alreadySentToday,
  computeIdempotencyKey
} from '@/services/notifications/eligibility';
import { defaultRanker } from '@/services/notifications/ranker';
import { sendCandidate } from '@/services/notifications/sender';
import { NotificationReason, limitReengagementToOne } from '@/notifications/constants';
import type { NotificationCandidate } from '@/notifications/types';

/**
 * Reasons allowed to exceed the user's soft daily cap by exactly one
 * (mirrors `isUrgent` in eligibility): the streak-at-risk last-chance window
 * and milestone moments. Never applies when the cap itself is 0.
 */
const URGENT_REASONS = new Set<string>([
  NotificationReason.STREAK_AT_RISK,
  NotificationReason.STREAK_BROKEN, // 48h restore window — time-sensitive
  NotificationReason.STREAK_MILESTONE,
]);

// ─── runEngineForUser ────────────────────────────────────────────────────────

/**
 * Run the full notification pipeline for one user.
 *
 *  1. Build context (bail if the user has no profile / preferences).
 *  2. Generate raw candidates from the personalization signals.
 *  3. Filter: eligibility gate → has a valid device → not already sent today.
 *  4. Rank survivors with the default rule-based ranker.
 *  5. Cap to the user's remaining daily quota (prefs.maxPerDay − already-sent,
 *     floored at 1 so a single high-priority candidate always escapes).
 *  6. Send each survivor via `sendCandidate`.
 *
 * Returns `{ candidates, sent }`. Never throws.
 */
export async function runEngineForUser(
  userId: string,
  now: Date = new Date()
): Promise<{ candidates: number; sent: number }> {
  try {
    // (1) Context. Null context = nothing to personalize against.
    const ctx = await buildNotificationContext(userId, now);
    if (!ctx) return { candidates: 0, sent: 0 };

    // Global kill-switch short-circuit — skip candidate work entirely.
    if (ctx.prefs && ctx.prefs.enabled === false) {
      return { candidates: 0, sent: 0 };
    }

    // (2) Generate.
    const candidates = await generateCandidates(ctx);
    if (!candidates || candidates.length === 0) {
      return { candidates: 0, sent: 0 };
    }

    // (3) Filter — three gates, cheapest first to avoid needless DB reads:
    //   a) eligibility (in-memory: prefs, quiet hours, category, daily cap)
    //   b) hasValidDevice (user-scoped → queried ONCE, not per candidate)
    //   c) alreadySentToday (per-candidate idempotency DB read)
    const eligible: NotificationCandidate[] = [];
    for (const candidate of candidates) {
      const decision = checkEligibility(candidate, ctx);
      if (decision.eligible) eligible.push(candidate);
    }

    if (eligible.length === 0) {
      return { candidates: candidates.length, sent: 0 };
    }

    // User-scoped device check — one DB call covers every eligible candidate.
    const userHasDevice = await hasValidDevice(userId);
    if (!userHasDevice) {
      return { candidates: candidates.length, sent: 0 };
    }

    // Per-candidate dedup. Idempotency key is deterministic per (user, reason,
    // localDate, entityId), so a replay within the same local day is a no-op.
    const survivors: NotificationCandidate[] = [];
    for (const candidate of eligible) {
      const idemKey = computeIdempotencyKey(candidate, ctx);
      const alreadySent = await alreadySentToday(idemKey);
      if (!alreadySent) survivors.push(candidate);
    }

    if (survivors.length === 0) {
      return { candidates: candidates.length, sent: 0 };
    }

    // (4) Rank. The ranker is pure — no IO — and may reorder/drop candidates.
    // At most one re-engagement push per user per day (streak pushes unaffected).
    const ranked = limitReengagementToOne(defaultRanker.rank(survivors, ctx));
    if (ranked.length === 0) {
      return { candidates: candidates.length, sent: 0 };
    }

    // (5) Cap to the remaining daily quota. A cap of 0 means ZERO — the old
    // Math.max(1, …) floor forced at least one notification per day even for
    // users who had opted down to none. At/over the cap, a single URGENT
    // candidate (streak at-risk / milestone) may still fire — but never when
    // the cap itself is 0.
    const cap = ctx.prefs?.maxPerDay ?? 0;
    const remaining = Math.max(0, cap - ctx.notificationsToday);
    let toSend = ranked.slice(0, remaining);
    if (toSend.length === 0 && remaining <= 0 && cap > 0) {
      const urgent = ranked.find((c) => URGENT_REASONS.has(c.reason));
      if (urgent) toSend = [urgent];
    }

    // (6) Send. Sequential to respect the user's pacing; each send is
    // independent and isolated — one failure doesn't skip the rest.
    let sent = 0;
    for (const candidate of toSend) {
      try {
        const result = await sendCandidate(candidate, ctx);
        if (result.sent) sent++;
      } catch (err: unknown) {
        // sendCandidate already swallows internally; this is defense-in-depth.
        console.warn('[engine] sendCandidate threw for', userId, err);
      }
    }

    return { candidates: candidates.length, sent };
  } catch (err: unknown) {
    console.warn('[engine] runEngineForUser failed for', userId, err);
    return { candidates: 0, sent: 0 };
  }
}

// ─── runEngineBatch ──────────────────────────────────────────────────────────

/**
 * Run the engine for a batch of users. Each user is isolated: an exception or
 * empty-context for one never stops the others. Returns aggregate counts.
 *
 * Concurrency is intentionally simple (sequential) — the scheduler batch size
 * is tuned so a single worker can clear it within one tick window, and per-user
 * pacing matters more than throughput here.
 */
export async function runEngineBatch(
  userIds: string[]
): Promise<{ processed: number; sent: number }> {
  let processed = 0;
  let sent = 0;

  if (!userIds || userIds.length === 0) {
    return { processed: 0, sent: 0 };
  }

  for (const userId of userIds) {
    try {
      const result = await runEngineForUser(userId);
      processed++;
      sent += result.sent;
    } catch (err: unknown) {
      // Isolated: log and move on. runEngineForUser already swallows, but a
      // thrown promise rejection (e.g. from a mock gone wrong) won't kill the
      // rest of the batch.
      console.warn('[engine] runEngineBatch user failed', userId, err);
    }
  }

  return { processed, sent };
}
