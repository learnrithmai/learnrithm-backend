/**
 * Daily-Task + Leaderboard + Coin-spend Controller
 *
 * Backs the server-authoritative XP/leveling economy:
 *   GET    /api/v2/user/daily-tasks                  → today's task list w/ status
 *   POST   /api/v2/user/daily-tasks/:taskType/complete → idempotent XP grant
 *   GET    /api/v2/leaderboard                        → all-time | weekly, top-N | around-me
 *   POST   /api/v2/user/spend-coins                   → debit coins, append -XpEvent
 *
 * Also exports `grantDailyLoginBonus()` which is hooked into
 * `getProgress` so the first progress fetch of the day auto-grants
 * `daily_login` XP (idempotent via the @@unique([userId,date,taskType]) upsert).
 *
 * Level is ALWAYS derived from total XP via `levelFromXp` — clients never
 * set their own level. All XP grants flow through `applyXp` so level-ups +
 * coin grants stay consistent with `xpLeveling.ts`.
 */

import { Request, Response } from "express";
import prisma from "@/config/db/prisma";
import {
  DAILY_TASK_XP,
  dailyTaskXp,
} from "@/utils/xpLeveling";
import {
  advanceDayStreak,
  AdvanceStreakResult,
  localDayStartUtc,
  STREAK_FREEZE_CAP,
  STREAK_FREEZE_COST_COINS,
  STREAK_RESTORE_COST_COINS,
  STREAK_RESTORE_WINDOW_HOURS,
} from "@/utils/streakEngine";
import { newUserProgressCreate } from "@/utils/userProgressDefaults";
import { sendStreakExtendedNotification } from "@/services/expoNotificationService";
import { awardXp, XpAwardResult } from "@/services/xp/awardXp";
import { onStreakAdvanced } from "@/services/xp/streakRewards";
import { NON_XP_LEDGER_SOURCES } from "@/config/xpEconomy";

// ─── Date helpers ────────────────────────────────────────────────────────────

/**
 * Start of the user's LOCAL day as a UTC-midnight Date — the stable key for
 * the `@db.Date` column AND the exact day boundary the streak engine
 * advances on (via `localDayString`). Daily-task dedup must key on this
 * local day, not the server's UTC day, or a UTC-vs-local mismatch can skip
 * or phantom-break streaks.
 */
export function startOfTodayLocal(timezone?: string | null): Date {
  return localDayStartUtc(new Date(), timezone);
}

/**
 * Run a Prisma batch/interactive transaction with retry on MongoDB write
 * conflicts (P2034). Concurrent requests that write the same user's docs
 * (e.g. daily_login completion racing a progress fetch / quiz save) can
 * transiently deadlock; retrying the same writes succeeds. The conflict is on
 * the write LOCK, not the values, so re-running the identical batch is safe.
 */
export async function withPrismaTxRetry<T>(
  fn: () => Promise<T>,
  maxAttempts = 4
): Promise<T> {
  let attempt = 0;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      return await fn();
    } catch (err: unknown) {
      const code = (err as { code?: string })?.code;
      attempt++;
      if (code === "P2034" && attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 40 * attempt)); // 40ms, 80ms, 120ms
        continue;
      }
      throw err;
    }
  }
}

/** Start of the current ISO week (Monday, UTC midnight). */
function startOfWeekUtc(): Date {
  const d = new Date();
  const day = d.getUTCDay(); // 0=Sun … 6=Sat
  const diffToMonday = day === 0 ? 6 : day - 1;
  return new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - diffToMonday),
  );
}

// ─── Shared apply+persist for daily tasks ───────────────────────────────────

export interface DailyTaskResult {
  taskType: string;
  date: string; // YYYY-MM-DD
  xpEarned: number;
  leveledUp: boolean;
  levelsGained: number;
  newLevel: number;
  nextLevelThreshold: number;
  newTotalXp: number;
  coinsGained: number;
  alreadyCompleted: boolean;
  /** Full award breakdown (absent when the task was already completed). */
  award?: XpAwardResult;
}

/**
 * Idempotently complete a daily task for `userId` and grant its XP.
 * - If already completed today → returns the prior award, NO re-grant.
 * - Otherwise: applyXp → update UserProgress (xp/level/threshold/coins) +
 *   append XpEvent(source:'daily') + upsert UserDailyTask row.
 *
 * Exposed for the `daily_login` auto-grant hook; the HTTP `complete` handler
 * is a thin wrapper over this.
 */
export async function applyDailyTask(
  userId: string,
  taskType: string,
): Promise<DailyTaskResult> {
  // ── User timezone + local-day key ──
  // One `UserDailyTask` row per LOCAL day. The same `timezone` feeds both the
  // day key here and the streak advance below, so the award and the streak
  // can never disagree about which day it is.
  const userRow = await prisma.user.findUnique({
    where: { id: userId },
    select: { timezone: true },
  });
  const timezone = userRow?.timezone ?? null;
  const date = startOfTodayLocal(timezone);
  const dateStr = date.toISOString().slice(0, 10);

  const base: DailyTaskResult = {
    taskType,
    date: dateStr,
    xpEarned: 0,
    leveledUp: false,
    levelsGained: 0,
    newLevel: 0,
    nextLevelThreshold: 0,
    newTotalXp: 0,
    coinsGained: 0,
    alreadyCompleted: false,
  };

  if (!(taskType in DAILY_TASK_XP)) {
    throw new Error(`Unknown daily task type: ${taskType}`);
  }

  const existing = await prisma.userDailyTask.findUnique({
    where: { userId_date_taskType: { userId, date, taskType } },
  });
  if (existing?.completed) {
    return {
      ...base,
      xpEarned: Number(existing.xpAwarded),
      alreadyCompleted: true,
    };
  }

  const progress = await prisma.userProgress.findUnique({
    where: { userId },
    // Select scalars only — projecting the composite `topicProgress` field
    // triggers a MongoDB "FieldPath must not end with '.'" $project error.
    select: {
      id: true, currentXp: true, currentLevel: true, nextLevelThreshold: true,
      coins: true, currentStreak: true, maxStreak: true, badges: true,
      lastActive: true, streakFreezeCount: true,
    },
  });
  if (!progress) {
    throw new Error(`UserProgress not found for user ${userId}`);
  }

  // ── Streak advance (daily_login only) ──
  // The streak advances on the first activity of the user's LOCAL day. Hooked
  // onto `daily_login` so the first progress-fetch of the day grants login XP
  // AND advances the streak in the same transaction (atomic, idempotent).
  // Reuses the `timezone` already fetched for the day key above.
  let streakAdvance: AdvanceStreakResult | null = null;
  if (taskType === "daily_login") {
    streakAdvance = advanceDayStreak({
      prevStreak: Number(progress.currentStreak ?? 0),
      prevMaxStreak: Number(progress.maxStreak ?? 0),
      lastActive: progress.lastActive ?? null,
      timezone,
      freezeCount: progress.streakFreezeCount ?? 0,
    });
  }

  const baseXp = dailyTaskXp(taskType);

  // Merge streak update fields into the same UserProgress update (atomic).
  // Empty unless this is a daily_login that actually advanced the streak.
  const streakUpdate: Record<string, any> = {};
  if (streakAdvance) {
    streakUpdate.currentStreak = BigInt(streakAdvance.newStreak);
    streakUpdate.maxStreak = BigInt(streakAdvance.newMaxStreak);
    streakUpdate.lastActive = streakAdvance.newLastActive;
    if (streakAdvance.freezesConsumed > 0) {
      streakUpdate.streakFreezeCount = {
        decrement: streakAdvance.freezesConsumed,
      };
    }
    if (streakAdvance.broke) {
      streakUpdate.lastBrokenStreak = BigInt(streakAdvance.previousStreak);
      streakUpdate.streakBrokenAt = new Date();
    }
  }

  // One award function (services/xp/awardXp). Daily tasks are flat: no
  // multipliers, no soft cap, and they never use up the first-session 2x.
  const award = await withPrismaTxRetry(() => prisma.$transaction(async (tx) => {
    const result = await awardXp(
      {
        userId,
        source: "daily_task",
        sourceId: `${taskType}-${dateStr}`,
        baseXp,
        meta: { taskType },
      },
      { tx, progress, timezone, extraProgressData: streakUpdate }
    );
    const xpAwarded = result.awarded ? result.xp : baseXp;
    await tx.userDailyTask.upsert({
      where: { userId_date_taskType: { userId, date, taskType } },
      create: {
        userId,
        date,
        taskType,
        completed: true,
        xpAwarded: BigInt(xpAwarded),
        completedAt: new Date(),
      },
      update: {
        completed: true,
        xpAwarded: BigInt(xpAwarded),
        completedAt: new Date(),
      },
    });
    return result;
  }));
  const xp = award.xp;
  const applied = {
    leveledUp: award.level.leveledUp,
    levelsGained: award.level.levelsGained,
    newLevel: award.level.after,
    nextLevelThreshold: award.level.nextLevelThreshold,
    newTotalXp: award.level.totalXp,
    coinsFromLevelUp: award.coins,
  };
  if (streakAdvance?.extended) onStreakAdvanced(userId, streakAdvance);

  // Non-blocking streak push (break, milestone, or simple extension).
  if (
    streakAdvance &&
    (streakAdvance.extended || streakAdvance.isMilestone || streakAdvance.broke)
  ) {
    sendStreakExtendedNotification(userId, {
      newStreak: streakAdvance.newStreak,
      previousStreak: streakAdvance.previousStreak,
      isMilestone: streakAdvance.isMilestone,
      broke: streakAdvance.broke,
    }).catch((err) =>
      console.error("[applyDailyTask] streak notification failed:", err),
    );
  }

  // Auto-complete `maintain_streak` when the user's streak was continued today
  // (extended by +1, or preserved by a Streak Freeze). Best-effort + idempotent.
  // Safe recursion: the inner call is for `maintain_streak` (not `daily_login`),
  // so it won't re-enter this branch.
  if (
    taskType === "daily_login" &&
    streakAdvance &&
    (streakAdvance.extended || streakAdvance.freezePreserved)
  ) {
    try {
      await applyDailyTask(userId, "maintain_streak");
    } catch (err) {
      console.error("[applyDailyTask] maintain_streak auto-complete failed:", err);
    }
  }

  return {
    ...base,
    xpEarned: xp,
    leveledUp: applied.leveledUp,
    levelsGained: applied.levelsGained,
    newLevel: applied.newLevel,
    nextLevelThreshold: applied.nextLevelThreshold,
    newTotalXp: applied.newTotalXp,
    coinsGained: applied.coinsFromLevelUp,
    award,
  };
}

/**
 * Auto-grant `daily_login` XP once per the user's LOCAL day. Idempotent +
 * best-effort: returns null if already granted today. Called from
 * `getProgress` so the first progress fetch of the day grants login XP.
 *
 * BUG-030: UserProgress rows previously existed only for users who had saved
 * a quiz, so login-only users never anchored the daily/streak engine and
 * their streak read 0 forever. The missing row is now lazily created here —
 * a brand-new user's first dashboard open creates it (race-safe upsert, not
 * find-then-create) and the same read starts the streak.
 */
export async function grantDailyLoginBonus(
  userId: string,
  userEmail?: string | null,
): Promise<DailyTaskResult | null> {
  try {
    const userRow = await prisma.user.findUnique({
      where: { id: userId },
      select: { timezone: true, email: true },
    });
    const date = startOfTodayLocal(userRow?.timezone ?? null);
    const existing = await prisma.userDailyTask.findUnique({
      where: {
        userId_date_taskType: { userId, date, taskType: "daily_login" },
      },
    });
    if (existing?.completed) return null;
    const progress = await prisma.userProgress.findUnique({
      where: { userId },
      select: { id: true },
    });
    if (!progress) {
      await prisma.userProgress.upsert({
        where: { userId },
        create: newUserProgressCreate(
          userId,
          userEmail ?? userRow?.email ?? "unknown@learnrithm.local",
          userRow?.timezone ?? null
        ),
        update: {},
      });
    }
    return await applyDailyTask(userId, "daily_login");
  } catch (err) {
    console.error("[grantDailyLoginBonus] failed", err);
    return null;
  }
}

// ─── HTTP handlers ──────────────────────────────────────────────────────────

/** GET /api/v2/user/daily-tasks → today's (local-day) task list w/ status. */
export const getDailyTasks = async (req: Request, res: Response) => {
  const user = req.user as { id: string };
  const userRow = await prisma.user.findUnique({
    where: { id: user.id },
    select: { timezone: true },
  });
  const date = startOfTodayLocal(userRow?.timezone ?? null);

  const rows = await prisma.userDailyTask.findMany({
    where: { userId: user.id, date },
  });
  const byType = new Map(rows.map((r) => [r.taskType, r]));

  const tasks = Object.keys(DAILY_TASK_XP).map((taskType) => {
    const row = byType.get(taskType);
    return {
      taskType,
      completed: row?.completed ?? false,
      xpAwarded: row ? Number(row.xpAwarded) : 0,
      xpAvailable: dailyTaskXp(taskType),
      completedAt: row?.completedAt ?? null,
    };
  });

  const totalAwarded = tasks.reduce((s, t) => s + t.xpAwarded, 0);
  const totalAvailable = tasks.reduce((s, t) => s + t.xpAvailable, 0);

  res.json({
    success: true,
    data: {
      date: date.toISOString().slice(0, 10),
      tasks,
      summary: {
        completed: tasks.filter((t) => t.completed).length,
        total: tasks.length,
        xpAwardedToday: totalAwarded,
        xpAvailableToday: totalAvailable,
      },
    },
  });
};

/**
 * POST /api/v2/user/daily-tasks/:taskType/complete
 *
 * HTTP entry restricted to `daily_login` only — it backs the auto-login flow
 * (`grantDailyLoginBonus` hook in `getProgress`). Every other task type is
 * auto-completed server-side when the user actually performs the action:
 *   - `complete_quiz`  → saveQuizResult
 *   - `get_80_percent` → saveQuizResult (accuracy ≥ 80)
 *   - `complete_lesson`→ completeTopic
 *   - `maintain_streak`→ applyDailyTask('daily_login') hook
 * Accepting manual completions for those would let clients cheat. Re-completing
 * an already-done task returns the prior award WITHOUT re-granting.
 */
export const completeDailyTask = async (req: Request, res: Response) => {
  const user = req.user as { id: string };
  const { taskType } = req.params;

  if (!(taskType in DAILY_TASK_XP)) {
    return res.status(400).json({
      success: false,
      message: `Invalid task type. Must be one of: ${Object.keys(DAILY_TASK_XP).join(", ")}`,
    });
  }

  // Only `daily_login` is completable via HTTP. All other task types are
  // auto-completed by the server when the underlying action happens.
  if (taskType !== "daily_login") {
    return res.status(403).json({
      success: false,
      message: "This task is auto-completed when you do the action",
    });
  }

  try {
    const result = await applyDailyTask(user.id, taskType);
    const status = result.alreadyCompleted ? 200 : 200; // both 200; flag in body
    return res.status(status).json({
      success: true,
      data: result,
      message: result.alreadyCompleted
        ? "Task already completed today"
        : "Task completed",
    });
  } catch (err: any) {
    if (/UserProgress not found/.test(err?.message || "")) {
      return res
        .status(404)
        .json({ success: false, message: "UserProgress not found" });
    }
    console.error("[completeDailyTask] failed", err);
    return res.status(500).json({ success: false, message: "Internal error" });
  }
};

// ─── Coin spend ─────────────────────────────────────────────────────────────

/**
 * POST /api/v2/user/spend-coins — debit coins and append a negative XpEvent
 * for the audit ledger. Body: { amount: number, reason?: string }.
 * `activatePowerUp` already decrements coins for power-up purchases; this is
 * the general-purpose spend endpoint (cosmetics, one-off perks, etc.).
 */
export const spendCoins = async (req: Request, res: Response) => {
  const user = req.user as { id: string };
  const { amount, reason } = req.body ?? {};

  if (
    typeof amount !== "number" ||
    !Number.isFinite(amount) ||
    amount <= 0 ||
    !Number.isInteger(amount)
  ) {
    return res.status(400).json({
      success: false,
      message: "amount must be a positive integer",
    });
  }

  const progress = await prisma.userProgress.findUnique({
    where: { userId: user.id },
    select: { coins: true, currentXp: true },
  });
  if (!progress) {
    return res
      .status(404)
      .json({ success: false, message: "UserProgress not found" });
  }

  const coinsBefore = Number(progress.coins);
  if (coinsBefore < amount) {
    return res
      .status(400)
      .json({ success: false, message: "Insufficient coins", balance: coinsBefore });
  }

  const coinsAfter = coinsBefore - amount;

  await prisma.$transaction([
    prisma.userProgress.update({
      where: { userId: user.id },
      data: { coins: { decrement: BigInt(amount) } },
    }),
    prisma.xpEvent.create({
      data: {
        userId: user.id,
        source: "spend",
        amount: BigInt(-amount),
        balanceAfter: BigInt(coinsAfter),
        metadata: {
          reason: reason || "unspecified",
          unit: "coins",
          cost: amount,
        } as any,
      },
    }),
  ]);

  res.json({
    success: true,
    data: { spent: amount, remainingCoins: coinsAfter },
  });
};

// ─── Streak Freeze purchase + Streak Restore ─────────────────────────────────

/**
 * POST /api/v2/user/streak-freeze/purchase
 *
 * Buy one Streak Freeze for `STREAK_FREEZE_COST_COINS` coins if the user is
 * below the `STREAK_FREEZE_CAP`. A freeze auto-covers a future missed day
 * (see `advanceDayStreak`). Coin spend is recorded as a negative XpEvent for
 * the audit ledger, mirroring `spendCoins`.
 */
export const purchaseStreakFreeze = async (req: Request, res: Response) => {
  const user = req.user as { id: string };

  try {
    const progress = await prisma.userProgress.findUnique({
      where: { userId: user.id },
      select: { coins: true, streakFreezeCount: true },
    });
    if (!progress) {
      return res
        .status(404)
        .json({ success: false, message: "UserProgress not found" });
    }

    const freezeCount = progress.streakFreezeCount ?? 0;
    if (freezeCount >= STREAK_FREEZE_CAP) {
      return res.status(400).json({
        success: false,
        message: `Streak-freeze cap reached (${STREAK_FREEZE_CAP})`,
        streakFreezeCount: freezeCount,
        cap: STREAK_FREEZE_CAP,
      });
    }

    const coinsBefore = Number(progress.coins);
    if (coinsBefore < STREAK_FREEZE_COST_COINS) {
      return res
        .status(400)
        .json({
          success: false,
          message: "Insufficient coins",
          balance: coinsBefore,
          cost: STREAK_FREEZE_COST_COINS,
        });
    }

    const coinsAfter = coinsBefore - STREAK_FREEZE_COST_COINS;

    await prisma.$transaction([
      prisma.userProgress.update({
        where: { userId: user.id },
        data: {
          coins: { decrement: BigInt(STREAK_FREEZE_COST_COINS) },
          streakFreezeCount: { increment: 1 },
        },
      }),
      prisma.xpEvent.create({
        data: {
          userId: user.id,
          source: "spend",
          amount: BigInt(-STREAK_FREEZE_COST_COINS),
          balanceAfter: BigInt(coinsAfter),
          metadata: {
            reason: "streak_freeze_purchase",
            unit: "coins",
            cost: STREAK_FREEZE_COST_COINS,
          } as any,
        },
      }),
    ]);

    return res.json({
      success: true,
      data: {
        streakFreezeCount: freezeCount + 1,
        remainingCoins: coinsAfter,
        cap: STREAK_FREEZE_CAP,
      },
    });
  } catch (err) {
    console.error("[purchaseStreakFreeze] failed", err);
    return res.status(500).json({ success: false, message: "Internal error" });
  }
};

/**
 * POST /api/v2/user/streak/restore
 *
 * Restore the most recently broken streak for `STREAK_RESTORE_COST_COINS`
 * coins, but only within `STREAK_RESTORE_WINDOW_HOURS` of the break. Sets
 * `currentStreak = lastBrokenStreak` and clears the break markers. Coin spend
 * is recorded as a negative XpEvent for the audit ledger.
 */
export const restoreStreak = async (req: Request, res: Response) => {
  const user = req.user as { id: string };

  try {
    const progress = await prisma.userProgress.findUnique({
      where: { userId: user.id },
      select: {
        coins: true,
        streakBrokenAt: true,
        lastBrokenStreak: true,
        maxStreak: true,
      },
    });
    if (!progress) {
      return res
        .status(404)
        .json({ success: false, message: "UserProgress not found" });
    }

    if (!progress.streakBrokenAt || progress.lastBrokenStreak == null) {
      return res
        .status(400)
        .json({ success: false, message: "No broken streak to restore" });
    }

    const brokenAt =
      progress.streakBrokenAt instanceof Date
        ? progress.streakBrokenAt
        : new Date(progress.streakBrokenAt);
    const hoursSinceBreak =
      (Date.now() - brokenAt.getTime()) / 3_600_000;
    if (hoursSinceBreak > STREAK_RESTORE_WINDOW_HOURS) {
      return res.status(400).json({
        success: false,
        message: `Streak-restore window (${STREAK_RESTORE_WINDOW_HOURS}h) has expired`,
        brokeAt: brokenAt.toISOString(),
        hoursSinceBreak: Math.round(hoursSinceBreak),
      });
    }

    const coinsBefore = Number(progress.coins);
    if (coinsBefore < STREAK_RESTORE_COST_COINS) {
      return res.status(400).json({
        success: false,
        message: "Insufficient coins",
        balance: coinsBefore,
        cost: STREAK_RESTORE_COST_COINS,
      });
    }

    const restoredStreak = Number(progress.lastBrokenStreak);
    const coinsAfter = coinsBefore - STREAK_RESTORE_COST_COINS;

    await prisma.$transaction([
      prisma.userProgress.update({
        where: { userId: user.id },
        data: {
          coins: { decrement: BigInt(STREAK_RESTORE_COST_COINS) },
          currentStreak: BigInt(restoredStreak),
          maxStreak: BigInt(Math.max(Number(progress.maxStreak || 0), restoredStreak)),
          streakBrokenAt: null,
          lastBrokenStreak: null,
        },
      }),
      prisma.xpEvent.create({
        data: {
          userId: user.id,
          source: "spend",
          amount: BigInt(-STREAK_RESTORE_COST_COINS),
          balanceAfter: BigInt(coinsAfter),
          metadata: {
            reason: "streak_restore",
            unit: "coins",
            cost: STREAK_RESTORE_COST_COINS,
            restoredStreak,
          } as any,
        },
      }),
    ]);

    return res.json({
      success: true,
      data: {
        currentStreak: restoredStreak,
        remainingCoins: coinsAfter,
      },
    });
  } catch (err) {
    console.error("[restoreStreak] failed", err);
    return res.status(500).json({ success: false, message: "Internal error" });
  }
};

// ─── Leaderboard ────────────────────────────────────────────────────────────

interface LeaderboardEntry {
  rank: number;
  userId: string;
  name: string;
  image: string | null;
  currentLevel: number | null;
  xp: number; // weeklyXp when scope=weekly
  isMe?: boolean;
}

/**
 * GET /api/v2/leaderboard
 * Query:
 *   - scope:     "all-time" (default) | "weekly"
 *   - aroundMe:  "true" → center the window on the requesting user's rank
 *   - limit:     number (default 20; max 100). Window size for aroundMe,
 *                top-N otherwise.
 *
 * All-time:  ranks by UserProgress.currentXp.
 * Weekly:    ranks by summed positive XpEvent.amount since Monday UTC.
 *
 * BigInts are converted to Number before serialization (res.json can't encode
 * BigInt). XP totals fit comfortably in Number precision for this product.
 */
export const getLeaderboard = async (req: Request, res: Response) => {
  const user = req.user as { id: string };
  const scope = (req.query.scope as string) === "weekly" ? "weekly" : "all-time";
  const aroundMe = req.query.aroundMe === "true";
  const limit = Math.max(
    1,
    Math.min(100, parseInt((req.query.limit as string) || "20", 10) || 20),
  );

  if (scope === "weekly") {
    const since = startOfWeekUtc();
    // Fetch a deep bench so we can locate the user's rank for aroundMe.
    const take = aroundMe ? 1000 : limit;
    const agg = await prisma.xpEvent.groupBy({
      by: ["userId"],
      where: { createdAt: { gte: since }, amount: { gt: 0 }, source: { notIn: NON_XP_LEDGER_SOURCES } },
      _sum: { amount: true },
      orderBy: { _sum: { amount: "desc" } },
      take,
    });

    const userIds = agg.map((a) => a.userId);
    const [users, progressRows] = await Promise.all([
      prisma.user.findMany({
        where: { id: { in: userIds } },
        select: { id: true, name: true, image: true },
      }),
      prisma.userProgress.findMany({
        where: { userId: { in: userIds } },
        select: { userId: true, currentLevel: true },
      }),
    ]);
    const userMap = new Map(users.map((u) => [u.id, u]));
    const levelMap = new Map(
      progressRows.map((p) => [p.userId, Number(p.currentLevel)]),
    );

    let entries: LeaderboardEntry[] = agg.map((a, i) => {
      const u = userMap.get(a.userId);
      return {
        rank: i + 1,
        userId: a.userId,
        name: u?.name ?? "Anonymous",
        image: u?.image ?? null,
        currentLevel: levelMap.get(a.userId) ?? null,
        xp: Number(a._sum.amount ?? 0),
        isMe: a.userId === user.id,
      };
    });

    entries = windowAroundUser(entries, user.id, aroundMe, limit);

    return res.json({
      success: true,
      data: {
        scope,
        weekStart: since.toISOString().slice(0, 10),
        entries,
        myUserId: user.id,
      },
    });
  }

  // all-time
  const take = aroundMe ? 1000 : Math.min(100, limit);
  const rows = await prisma.userProgress.findMany({
    orderBy: { currentXp: "desc" },
    take,
    select: { userId: true, currentXp: true, currentLevel: true },
  });

  const userIds = rows.map((r) => r.userId);
  const users = await prisma.user.findMany({
    where: { id: { in: userIds } },
    select: { id: true, name: true, image: true },
  });
  const userMap = new Map(users.map((u) => [u.id, u]));

  let entries: LeaderboardEntry[] = rows.map((r, i) => {
    const u = userMap.get(r.userId);
    return {
      rank: i + 1,
      userId: r.userId,
      name: u?.name ?? "Anonymous",
      image: u?.image ?? null,
      currentLevel: Number(r.currentLevel),
      xp: Number(r.currentXp),
      isMe: r.userId === user.id,
    };
  });

  entries = windowAroundUser(entries, user.id, aroundMe, limit);

  res.json({
    success: true,
    data: { scope, entries, myUserId: user.id },
  });
};

/** Slice `entries` (already ranked) to a window of `limit` centered on the user. */
function windowAroundUser(
  entries: LeaderboardEntry[],
  userId: string,
  aroundMe: boolean,
  limit: number,
): LeaderboardEntry[] {
  if (!aroundMe) return entries.slice(0, limit);
  const myIdx = entries.findIndex((e) => e.userId === userId);
  if (myIdx === -1) {
    // User has no ranked XP this period — return top `limit` as a fallback.
    return entries.slice(0, limit);
  }
  const half = Math.floor(limit / 2);
  const start = Math.max(0, myIdx - half);
  return entries.slice(start, start + limit);
}
