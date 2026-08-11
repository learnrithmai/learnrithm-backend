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
  applyXp,
} from "@/utils/xpLeveling";

// ─── Date helpers (UTC, to match `@db.Date` semantics) ──────────────────────

/** Start of today as a UTC midnight Date (stable key for `@db.Date`). */
function startOfTodayUtc(): Date {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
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
  const date = startOfTodayUtc();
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
    },
  });
  if (!progress) {
    throw new Error(`UserProgress not found for user ${userId}`);
  }

  const xp = dailyTaskXp(taskType);
  const before = Number(progress.currentXp);
  const applied = applyXp(before, xp);

  await prisma.$transaction([
    prisma.userDailyTask.upsert({
      where: { userId_date_taskType: { userId, date, taskType } },
      create: {
        userId,
        date,
        taskType,
        completed: true,
        xpAwarded: BigInt(xp),
        completedAt: new Date(),
      },
      update: {
        completed: true,
        xpAwarded: BigInt(xp),
        completedAt: new Date(),
      },
    }),
    prisma.userProgress.update({
      where: { userId },
      data: {
        currentXp: BigInt(applied.newTotalXp),
        currentLevel: BigInt(applied.newLevel),
        nextLevelThreshold: BigInt(applied.nextLevelThreshold),
        coins: { increment: BigInt(applied.coinsFromLevelUp) },
      },
    }),
    prisma.xpEvent.create({
      data: {
        userId,
        source: "daily",
        sourceId: `${taskType}-${dateStr}`,
        amount: BigInt(xp),
        balanceAfter: BigInt(applied.newTotalXp),
        metadata: {
          taskType,
          leveledUp: applied.leveledUp,
          levelsGained: applied.levelsGained,
          coinsFromLevelUp: applied.coinsFromLevelUp,
        } as any,
      },
    }),
  ]);

  return {
    ...base,
    xpEarned: xp,
    leveledUp: applied.leveledUp,
    levelsGained: applied.levelsGained,
    newLevel: applied.newLevel,
    nextLevelThreshold: applied.nextLevelThreshold,
    newTotalXp: applied.newTotalXp,
    coinsGained: applied.coinsFromLevelUp,
  };
}

/**
 * Auto-grant `daily_login` XP once per UTC day. Idempotent + best-effort:
 * returns null if no progress row or already granted today. Called from
 * `getProgress` so the first progress fetch of the day grants login XP.
 */
export async function grantDailyLoginBonus(
  userId: string,
): Promise<DailyTaskResult | null> {
  try {
    const date = startOfTodayUtc();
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
    if (!progress) return null; // nothing to grant against yet
    return await applyDailyTask(userId, "daily_login");
  } catch (err) {
    console.error("[grantDailyLoginBonus] failed", err);
    return null;
  }
}

// ─── HTTP handlers ──────────────────────────────────────────────────────────

/** GET /api/v2/user/daily-tasks → today's task list with completion status. */
export const getDailyTasks = async (req: Request, res: Response) => {
  const user = req.user as { id: string };
  const date = startOfTodayUtc();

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
 * Idempotent XP grant for a daily task. Re-completing a task that's already
 * done today returns the prior award WITHOUT re-granting.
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
      where: { createdAt: { gte: since }, amount: { gt: 0 } },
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
