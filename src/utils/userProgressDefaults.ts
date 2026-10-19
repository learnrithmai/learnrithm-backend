/**
 * Canonical create-payload for a brand-new `UserProgress` row.
 *
 * The quiz-save paths (quiz-result-controller, quizFlowController,
 * quiz-controller) each inline this same default set; `grantDailyLoginBonus`
 * (daily-task-controller) reuses it to lazily create the row for login-only
 * users, so a row created on first dashboard open is indistinguishable from
 * one created by a first quiz save.
 *
 * `lastActive` is seeded to the user's PREVIOUS local day (via the streak
 * engine's own day helper) instead of "now": that makes the first
 * `applyDailyTask` grant advance the streak to 1 on day 1 — the engine's own
 * "first-ever activity" semantics (streakEngine.advanceDayStreak treats
 * no-prior-activity as streak 1) — deterministically, regardless of the
 * server's clock position inside the user's local day.
 */

import { xpForLevel } from "@/utils/xpLeveling";
import { localDayStartUtc } from "@/utils/streakEngine";

export function newUserProgressCreate(
  userId: string,
  userEmail: string,
  timezone?: string | null
) {
  return {
    userId,
    userEmail,
    currentXp: BigInt(0),
    currentLevel: BigInt(1),
    nextLevelThreshold: BigInt(xpForLevel(1)),
    coins: BigInt(0),
    currentStreak: BigInt(0),
    maxStreak: BigInt(0),
    overallAccuracy: 0,
    totalQuizzesTaken: BigInt(0),
    totalQuestionsAnswered: BigInt(0),
    totalCorrectAnswers: BigInt(0),
    totalStudyTime: BigInt(0),
    badges: [] as string[],
    lastActive: localDayStartUtc(
      new Date(Date.now() - 24 * 3_600_000),
      timezone
    ),
    topicProgress: {},
  };
}
