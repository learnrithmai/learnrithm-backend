/**
 * Per-user "is the app on screen polling a job" presence.
 *
 * GET /ai/jobs/:jobId marks the polling user. Completion pushes (course ready)
 * are skipped while the learner polled within POLL_PRESENCE_MS — they are
 * looking at the result already. Same 20s rule backgroundJobs uses per job.
 */
export const USER_POLL_PRESENCE_MS = 20_000;

const lastUserPollAt = new Map<string, number>();

export function markUserPolled(userId: string, nowMs: number = Date.now()): void {
  if (!userId) return;
  lastUserPollAt.set(userId, nowMs);
  // Bounded: drop stale entries opportunistically.
  if (lastUserPollAt.size > 5000) {
    for (const [k, t] of lastUserPollAt) {
      if (nowMs - t >= USER_POLL_PRESENCE_MS) lastUserPollAt.delete(k);
    }
  }
}

export function wasUserRecentlyPolling(userId: string, nowMs: number = Date.now()): boolean {
  const t = lastUserPollAt.get(userId);
  return t !== undefined && nowMs - t < USER_POLL_PRESENCE_MS;
}

/** Test hook. */
export function __resetPollPresenceForTests(): void {
  lastUserPollAt.clear();
}
