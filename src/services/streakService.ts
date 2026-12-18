/**
 * streakService — race-free DB-backed streak advance.
 *
 * The single entry point quiz / lesson / login paths SHOULD call on the first
 * activity of a user's local day. It wraps the pure `streakEngine.advanceDayStreak`
 * algorithm with:
 *
 *   1. A conditional `updateMany` keyed on `lastActive` — if another writer
 *      landed first (e.g. a quiz-completion and a lesson-start racing across a
 *      local-midnight boundary), the WHERE clause misses, `count === 0`, and we
 *      re-read + recompute exactly once. This is the difference from the old
 *      callers, which did a read-then-write OUTSIDE any transaction and could
 *      double-increment the streak.
 *   2. Fire-and-forget side effects (milestone / extend notification + activity
 *      event) that NEVER throw into the caller. A notification-router gap or a
 *      Mongo blip must not roll back learning.
 *
 * Streak source of truth = `UserProgress` (currentStreak/maxStreak/lastActive/
 * streakFreezeCount/lastBrokenStreak/streakBrokenAt). The `User.currentStreak` /
 * `longestStreak` / `lastStreakDate` fields are GHOST fields — never read or
 * written here.
 *
 * NOTE: `activityService.recordEvent` does not exist yet (engagement-system
 * task #7 is pending). We write the `UserActivityEvent` row inline via prisma
 * so the side effect lands today; swap for `recordEvent(...)` when it ships.
 */

import prisma from '@/config/db/prisma';
import { advanceDayStreak } from '@/utils/streakEngine';
import type { AdvanceStreakResult } from '@/utils/streakEngine';
import { NotificationReason } from '@/notifications/constants';
import { sendImmediateNotification } from '@/services/notifications/sender';
import { isStreakMilestone as isPushMilestone } from '@/notifications/constants';
import { wasStreakNudgedToday } from '@/services/scheduler/streakReminderService';
import { onStreakAdvanced, streakMilestoneCoins } from '@/services/xp/streakRewards';

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Advance the user's day-streak on activity, race-free.
 *
 * Returns `{ result, changed }`:
 *   - `changed: false` for an idempotent same-day call, a lost race, a missing
 *     progress row, or any swallowed error. The caller must not branch on
 *     streak state in a way that throws.
 *   - `changed: true` when the DB row was actually updated.
 *
 * NEVER throws — all failure modes are caught and surfaced as `changed: false`.
 */
export async function applyStreakAdvanceOnActivity(
  userId: string,
  now: Date = new Date()
): Promise<{ result: AdvanceStreakResult; changed: boolean }> {
  try {
    const { progress, tz } = await loadState(userId);
    if (!progress) {
      // No baseline state. Quiz / lesson callers upsert a default UserProgress
      // row before recording the activity, so this branch is rare; we treat it
      // as a no-op rather than fabricating state the caller didn't authorize.
      return { result: zeroResult(now), changed: false };
    }

    const result = compute(progress, tz, now);
    if (!result.extended && !result.broke && !result.freezePreserved) {
      // Idempotent same-day re-entry: engine said nothing changed.
      return { result, changed: false };
    }

    // Conditional update — the WHERE lastActive clause is the race guard.
    const wrote = await persistAdvance(progress, result, now);
    if (wrote) {
      emitSideEffects(userId, result, now);
      return { result, changed: true };
    }

    // ── Race: another writer changed `lastActive` between our read + write.
    //    Re-read the row, recompute, and try exactly once more.
    const fresh = await prisma.userProgress.findUnique({ where: { userId } });
    if (!fresh) return { result, changed: false };

    const retry = compute(fresh, tz, now);
    if (!retry.extended && !retry.broke && !retry.freezePreserved) {
      // The other writer already advanced the streak for this local day.
      return { result: retry, changed: false };
    }
    const wroteRetry = await persistAdvance(fresh, retry, now);
    if (!wroteRetry) {
      // Lost twice in a row — give up; the winning writer owns the correct state.
      return { result: retry, changed: false };
    }
    emitSideEffects(userId, retry, now);
    return { result: retry, changed: true };
  } catch (err) {
    console.warn(
      `[streakService] applyStreakAdvanceOnActivity failed for ${userId}:`,
      err instanceof Error ? err.message : err
    );
    return { result: zeroResult(now), changed: false };
  }
}

// ─── Internals ───────────────────────────────────────────────────────────────

/** Load UserProgress + the user's timezone (timezone lives on User). */
async function loadState(
  userId: string
): Promise<{ progress: Awaited<ReturnType<typeof prisma.userProgress.findUnique>>; tz: string | null }> {
  const [progress, user] = await Promise.all([
    prisma.userProgress.findUnique({ where: { userId } }),
    prisma.user.findUnique({ where: { id: userId }, select: { timezone: true } }),
  ]);
  return { progress, tz: user?.timezone ?? null };
}

/** Pure compute wrapper — centralizes the BigInt → number coercion. */
function compute(
  progress: NonNullable<Awaited<ReturnType<typeof prisma.userProgress.findUnique>>>,
  tz: string | null,
  now: Date
): AdvanceStreakResult {
  return advanceDayStreak({
    prevStreak: Number(progress.currentStreak),
    prevMaxStreak: Number(progress.maxStreak),
    lastActive: progress.lastActive ?? null,
    now,
    timezone: tz,
    freezeCount: Number(progress.streakFreezeCount ?? 0),
  });
}

/**
 * Conditional update. Returns true if the row was written, false if the
 * `lastActive` guard missed (race). The `where.lastActive` MUST match the value
 * we read — any diverging writer will flip it to a different day.
 *
 * NOTE: `streakFreezeCount` is an `Int` column, so we keep plain-number
 * arithmetic here (NOT BigInt) — a BigInt would fail Prisma's Int coercion.
 */
async function persistAdvance(
  progress: NonNullable<Awaited<ReturnType<typeof prisma.userProgress.findUnique>>>,
  result: AdvanceStreakResult,
  now: Date
): Promise<boolean> {
  const update = await prisma.userProgress.updateMany({
    where: { id: progress.id, lastActive: progress.lastActive },
    data: {
      currentStreak: BigInt(result.newStreak),
      maxStreak: BigInt(result.newMaxStreak),
      lastActive: result.newLastActive,
      streakFreezeCount: Number(progress.streakFreezeCount ?? 0) - result.freezesConsumed,
      ...(result.broke
        ? { lastBrokenStreak: BigInt(result.previousStreak), streakBrokenAt: now }
        : {}),
    },
  });
  return update.count > 0;
}

/**
 * Fire-and-forget: milestone / extend notification + activity event.
 * `Promise.all(...).catch(console.warn)` so a side-effect failure never throws
 * into the caller (the streak DB write has already succeeded at this point).
 *
 * A milestone is a strict superset of extended in this engine (any milestone
 * day also has `extended === true`), so the branching is: milestone → celebrate,
 * otherwise plain extend → acknowledge. Breaks are silent here (a separate
 * win-back flow owns them).
 */
function emitSideEffects(userId: string, result: AdvanceStreakResult, now: Date): void {
  const tasks: Promise<unknown>[] = [];

  // Immediate lifecycle notifications go through the engine's full pipeline
  // (templates, preferences, quiet hours, dedup logging) — NOT the raw push
  // router. The router bypassed all of that: hardcoded off-voice copy, no
  // NotificationLog row (so the scheduler's dedup couldn't see it and the
  // milestone double-fired minutes later with different copy), and no
  // quiet-hours / category-opt-out respect.
  // Push milestones follow the notification ladder (3/7/14/30/50/100/365…).
  // A plain extension ("streak saved") is pushed only when an at-risk nudge
  // went out today, so it closes that loop instead of pinging every day.
  if (result.extended && streakMilestoneCoins(result.newStreak) > 0) {
    // Coin milestone: pays the coins and sends the one milestone push.
    onStreakAdvanced(userId, result);
  } else if (result.extended && isPushMilestone(result.newStreak)) {
    tasks.push(
      sendImmediateNotification(NotificationReason.STREAK_MILESTONE, userId, {
        streak: result.newStreak
      }, { entityType: 'streak' })
    );
  } else if (result.extended) {
    tasks.push(
      wasStreakNudgedToday(userId, now).then((nudged) =>
        nudged
          ? sendImmediateNotification(NotificationReason.STREAK_EXTENDED, userId, {
              streak: result.newStreak
            }, { entityType: 'streak' })
          : undefined
      )
    );
  }

  if (result.extended) {
    tasks.push(recordStreakEvent(userId, result, now));
  }

  Promise.all(tasks).catch((err) =>
    console.warn(
      `[streakService] side effect failed for ${userId}:`,
      err instanceof Error ? err.message : err
    )
  );
}

/** Record a STREAK_EXTENDED activity event (inline until activityService ships). */
async function recordStreakEvent(
  userId: string,
  result: AdvanceStreakResult,
  now: Date
): Promise<void> {
  await prisma.userActivityEvent.create({
    data: {
      userId,
      eventType: NotificationReason.STREAK_EXTENDED, // 'STREAK_EXTENDED'
      entityType: 'streak',
      metadata: {
        streak: result.newStreak,
        maxStreak: result.newMaxStreak,
        milestone: result.isMilestone,
      },
      occurredAt: now,
    },
  });
}

/** Synthetic no-op result for the missing-row / error paths. */
function zeroResult(now: Date): AdvanceStreakResult {
  return {
    newStreak: 0,
    newMaxStreak: 0,
    newLastActive: now,
    previousStreak: 0,
    extended: false,
    broke: false,
    freezesConsumed: 0,
    freezePreserved: false,
    isMilestone: false,
  };
}
