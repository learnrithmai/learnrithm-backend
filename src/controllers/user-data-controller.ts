/**
 * User Data Controller
 *
 * Additional user-related endpoints beyond CRUD:
 * - GET /user/me — subscription/plan data (unified across all payment providers)
 * - POST /user/image — update profile image (with auth!)
 * - GET /user/quiz-data — dashboard aggregation
 */

import { Request, Response } from "express";
import prisma from "@/config/db/prisma";
import { getUnifiedSubscriptionStatus, getSubscriptionDetails } from "@/utils/paymentUtils";
import { levelFromXp } from "@/utils/xpLeveling";
import { grantDailyLoginBonus } from "@/controllers/daily-task-controller";
import { randomUUID } from "crypto";
import { DOUBLE_XP_POWER_UP_ID, SHOP_CONFIG } from "@/config/xpEconomy";
import { buildEconomySummary, EconomySummary } from "@/services/xp/progressSummary";
import { purchaseItem, ShopError } from "@/services/xp/shop";
import { getUserUsageStats } from "@/utils/usageUtils";

/** GET /user/me — subscription/plan info for the authenticated user */
export const getMe = async (req: Request, res: Response) => {
  console.log('[DEBUG] getMe - Called');
  console.log('[DEBUG] getMe - req.user:', req.user ? 'exists' : 'MISSING');

  const user = req.user as { id: string; email: string };

  if (!user || !user.id) {
    console.log('[DEBUG] getMe - No user or user.id in request');
    return res.status(400).json({ error: "Invalid user data in request" });
  }

  console.log('[DEBUG] getMe - User ID:', user.id, 'Email:', user.email);

  // Fetch user and their subscriptions in parallel
  const [dbUser, userSubscriptions] = await Promise.all([
    prisma.user.findUnique({ where: { id: user.id } }),
    prisma.subscription.findMany({
      where: {
        userId: user.id,
        email: user.email,
      },
      orderBy: {
        subscriptionCreatedAt: 'desc',
      },
    }),
  ]);

  if (!dbUser) return res.status(404).json({ error: "User not found" });

  // Use type assertion for subscription fields (may exist on MongoDB doc but not in schema)
  type UserWithSubscription = typeof dbUser & {
    subscriptionStatus?: string | null;
    polarSubscriptionId?: string | null;
    polarCustomerId?: string | null;
    currentPeriodStart?: Date | null;
    currentPeriodEnd?: Date | null;
    subscriptionCreated?: Date | null;
    // RevenueCat fields (now in schema but may need assertion for type safety)
    isPro?: boolean | null;
    revenuecatUserId?: string | null;
    subscriptionPlan?: string | null;
    subscriptionExpiresAt?: Date | null;
    subscriptionPurchasedAt?: Date | null;
    revenuecatEntitlements?: string[] | null;
  };

  const u = dbUser as UserWithSubscription;

  // Get unified subscription status across all payment providers
  const unifiedStatus = await getUnifiedSubscriptionStatus(dbUser, userSubscriptions);

  // Get detailed subscription information for debugging
  const subscriptionDetails = await getSubscriptionDetails(dbUser, userSubscriptions);

  res.json({
    // Basic user profile fields
    id: dbUser.id,
    name: dbUser.name,
    email: dbUser.email,
    age: dbUser.age ? Number(dbUser.age) : null,
    // BUG-015 follow-up: DOB was saved fine but never returned, so the
    // Profile showed "Not set" after every fresh login (F1 finding).
    birthDate: dbUser.birthDate ? new Date(dbUser.birthDate).toISOString() : null,
    country: dbUser.country,
    // A1 hydration: the app can restore the AI language on fresh installs
    // (the picker saves via POST /user/update-language; without this the
    // backend value was write-only).
    language: dbUser.language ?? null,
    method: dbUser.method,
    isVerified: dbUser.isVerified,
    // Handle lastLogin - it might be a string from MongoDB or a Date object
    lastLogin: dbUser.lastLogin
      ? (typeof dbUser.lastLogin === 'string'
        ? new Date(dbUser.lastLogin).toISOString()
        : dbUser.lastLogin.toISOString())
      : null,
    image: dbUser.image || null,

    // Unified subscription status (checks all providers)
    isPro: unifiedStatus.isPro,
    subscriptionStatus: unifiedStatus.status,
    subscriptionPlan: unifiedStatus.plan,
    subscriptionExpiresAt: unifiedStatus.expiresAt
      ? (typeof unifiedStatus.expiresAt === 'string'
        ? unifiedStatus.expiresAt
        : unifiedStatus.expiresAt.toISOString())
      : null,
    subscriptionSource: unifiedStatus.source,

    // Legacy fields for backward compatibility
    plan: dbUser.plan || "free",
    polarSubscriptionId: u.polarSubscriptionId,
    polarCustomerId: u.polarCustomerId,
    currentPeriodStart: u.currentPeriodStart?.toISOString() || null,
    currentPeriodEnd: u.currentPeriodEnd?.toISOString() || null,
    subscriptionCreated: u.subscriptionCreated?.toISOString() || null,

    // RevenueCat-specific fields
    revenuecatUserId: u.revenuecatUserId || null,
    revenuecatEntitlements: u.revenuecatEntitlements || [],
    subscriptionPurchasedAt: u.subscriptionPurchasedAt
      ? (typeof u.subscriptionPurchasedAt === 'string'
        ? u.subscriptionPurchasedAt
        : u.subscriptionPurchasedAt.toISOString())
      : null,

    // Detailed breakdown by provider (for debugging)
    allSources: subscriptionDetails.allSources,
  });
};

/** POST /user/image — update profile image */
export const updateImage = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string };
  const { imageUrl } = req.body;

  if (!imageUrl) return res.status(400).json({ success: false, error: "Missing imageUrl" });

  const updatedUser = await prisma.user.update({
    where: { id: user.id },
    data: { image: imageUrl },
  });

  res.json({ success: true, imageUrl: updatedUser.image });
};

/** GET /user/quiz-data — dashboard aggregation */
export const getQuizDashboard = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string };
  const url = new URL(req.url, `http://${req.headers.host}`);
  const limit = parseInt(url.searchParams.get("limit") || "10");
  const page = parseInt(url.searchParams.get("page") || "1");
  const topic = url.searchParams.get("topic") || undefined;
  const skip = (page - 1) * limit;

  const topicFilter = topic ? { topic } : {};

  const [userProgress, quizResults, totalCount, topicStats, recentTopics, weakAndStrongTopics] = await Promise.all([
    prisma.userProgress.findUnique({ where: { userId: user.id } }),
    prisma.quizResult.findMany({
      where: { userId: user.id, ...topicFilter },
      include: { analysis: true, reward: true },
      orderBy: { createdAt: "desc" },
      skip,
      take: limit,
    }),
    prisma.quizResult.count({ where: { userId: user.id, ...topicFilter } }),
    prisma.quizResult.groupBy({
      by: ["topic"],
      where: { userId: user.id },
      _avg: { accuracy: true },
      _count: { id: true },
      orderBy: { _count: { id: "desc" } },
    }),
    prisma.quizResult.findMany({
      where: { userId: user.id, createdAt: { gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) } },
      select: { topic: true, createdAt: true },
      orderBy: { createdAt: "desc" },
      take: 5,
    }),
    (async () => {
      // Get topics with at least 2 quizzes for weak/strong analysis
      const stats = await prisma.quizResult.groupBy({
        by: ["topic"],
        where: { userId: user.id },
        _avg: { accuracy: true },
        _count: { id: true },
      });
      const qualifiedTopics = stats.filter((s) => s._count.id >= 2).map((s) => s.topic);
      if (qualifiedTopics.length === 0) return [];
      return prisma.quizResult.groupBy({
        by: ["topic"],
        where: { userId: user.id, topic: { in: qualifiedTopics } },
        _avg: { accuracy: true },
        orderBy: { _avg: { accuracy: "asc" } },
      });
    })(),
  ]);

  const dashboardData = {
    overview: {
      totalQuizzesTaken: userProgress?.totalQuizzesTaken || 0,
      totalQuestionsAnswered: userProgress?.totalQuestionsAnswered || 0,
      totalCorrectAnswers: userProgress?.totalCorrectAnswers || 0,
      overallAccuracy: userProgress?.overallAccuracy || 0,
      currentStreak: userProgress?.currentStreak || 0,
      maxStreak: userProgress?.maxStreak || 0,
      totalStudyTime: userProgress?.totalStudyTime || 0,
    },
    rewards: {
      currentXp: userProgress?.currentXp || 0,
      currentLevel: userProgress?.currentLevel || 1,
      nextLevelThreshold: userProgress?.nextLevelThreshold || 100,
      coins: userProgress?.coins || 0,
      badges: userProgress?.badges || [],
    },
    topicPerformance: topicStats.map((s) => ({
      topic: s.topic,
      averageAccuracy: s._avg.accuracy || 0,
      quizzesTaken: s._count.id,
    })),
    recentActivity: {
      recentTopics: recentTopics.map((r) => ({ topic: r.topic, date: r.createdAt })),
    },
    insights: {
      weakestTopics: weakAndStrongTopics.slice(0, 3).map((t) => ({ topic: t.topic, accuracy: t._avg.accuracy || 0 })),
      strongestTopics: [...weakAndStrongTopics].reverse().slice(0, 3).map((t) => ({ topic: t.topic, accuracy: t._avg.accuracy || 0 })),
    },
    quizHistory: {
      results: quizResults,
      pagination: { total: totalCount, page, limit, pages: Math.ceil(totalCount / limit) },
    },
  };

  res.json({ success: true, data: dashboardData });
};

// ─── Power-Up Definitions ───────────────────────────────────
// The only power-up is the one that has a real effect: Double XP for 30
// minutes, applied inside services/xp/awardXp. The old time-extension /
// hint-boost / mistake-shield entries took coins and did nothing, so they are
// no longer offered. Buying goes through the coin shop (POST /shop/purchase).

interface PowerUpDef {
  id: string;
  name: string;
  description: string;
  effect: string;
  duration: number;
  cooldown: number;
  cost: number;
}

const DOUBLE_XP_ITEM = SHOP_CONFIG.items.double_xp_30;
const AVAILABLE_POWER_UPS: Record<string, PowerUpDef> = {
  "double-xp": {
    id: "double-xp",
    name: DOUBLE_XP_ITEM.name,
    description: DOUBLE_XP_ITEM.description,
    effect: "xp_multiplier",
    duration: SHOP_CONFIG.doubleXpMinutes,
    cooldown: 0,
    cost: DOUBLE_XP_ITEM.price,
  },
};

// ─── Update Level ───────────────────────────────────────────

/**
 * POST /user/update-level — reconcile persisted level/threshold from XP.
 *
 * DEPRECATION: level is now server-derived from total XP via `levelFromXp`.
 * The client body (`newLevel`, `remainingXp`) is IGNORED — XP grants (daily
 * tasks, quizzes, etc.) are the only way to move level. This endpoint simply
 * re-reads `currentXp`, recomputes `level` + `nextLevelThreshold`, persists
 * them so denormalized columns stay in sync, and returns the derived state.
 * Call after any client-side action that may have changed XP out-of-band.
 */
export const updateLevel = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string };
  // Body params (newLevel/remainingXp) are accepted for backward compat but
  // intentionally not trusted — level is derived from XP.

  const progress = await prisma.userProgress.findUnique({
    where: { userId: user.id },
    // Select scalars only — projecting the composite `topicProgress` field
    // triggers a MongoDB "FieldPath must not end with '.'" $project error.
    select: {
      id: true, currentXp: true, currentLevel: true, nextLevelThreshold: true,
      coins: true, currentStreak: true, maxStreak: true, badges: true,
    },
  });
  if (!progress) {
    return res
      .status(404)
      .json({ success: false, message: "UserProgress not found" });
  }

  const totalXp = Number(progress.currentXp);
  const info = levelFromXp(totalXp);

  // Milestone badge (every 5 levels) — only added if not already present.
  const currentBadges: string[] = (progress.badges as string[]) || [];
  const milestoneBadge =
    info.level % 5 === 0 ? `Level ${info.level} Milestone` : null;

  const updateData: {
    currentLevel: bigint;
    nextLevelThreshold: bigint;
    badges?: string[];
  } = {
    currentLevel: BigInt(info.level),
    nextLevelThreshold: BigInt(info.nextLevelThreshold),
    // currentXp is the source of truth — NOT overwritten from the client.
  };
  if (milestoneBadge && !currentBadges.includes(milestoneBadge)) {
    updateData.badges = [...currentBadges, milestoneBadge];
  }

  await prisma.userProgress.update({
    where: { userId: user.id },
    data: updateData,
  });

  res.json({
    success: true,
    data: {
      level: info.level,
      currentXp: totalXp,
      nextLevelThreshold: info.nextLevelThreshold,
      xpIntoLevel: info.xpIntoLevel,
      xpToNextLevel: info.xpToNextLevel,
      progressPct: info.progressPct,
      badges: updateData.badges ?? currentBadges,
      deprecated: "Level is derived from XP; client-supplied newLevel is ignored.",
    },
  });
};

// ─── Recent Quizzes ─────────────────────────────────────────

/** GET /user/recent-quizzes — fetch recent quiz results with optional dedup */
export const getRecentQuizzes = async (req: Request, res: Response) => {
  const user = req.user as { id: string };
  const limitParam = req.query.limit as string | undefined;
  const limit = limitParam ? parseInt(limitParam, 10) : 5;
  const dedupParam = req.query.dedup as string | undefined;
  const deduplicateByTopic = dedupParam !== "false";

  const recentQuizzes = await prisma.quizResult.findMany({
    where: { userId: user.id },
    orderBy: { createdAt: "desc" },
    take: deduplicateByTopic ? 50 : limit,
    include: { analysis: true, reward: true },
  });

  let results = recentQuizzes;
  if (deduplicateByTopic) {
    const topicMap = new Map<string, typeof recentQuizzes[number]>();
    for (const quiz of recentQuizzes) {
      if (!topicMap.has(quiz.topic) || new Date(quiz.createdAt) > new Date(topicMap.get(quiz.topic)!.createdAt)) {
        topicMap.set(quiz.topic, quiz);
      }
    }
    results = Array.from(topicMap.values())
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .slice(0, limit);
  }

  res.json({ success: true, data: results });
};

// ─── User Progress ──────────────────────────────────────────

/** GET /user/progress — fetch user progress (level, XP, badges, etc.) */
export const getProgress = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string };

  // Auto-grant `daily_login` XP — idempotent via the @@unique upsert, so the
  // first progress fetch of the user's LOCAL day grants login XP exactly once.
  // Also lazily creates the UserProgress row for brand-new/login-only users
  // (BUG-030) so the first dashboard open starts the streak engine. Errors
  // are swallowed (best-effort) so progress fetch never breaks on bonus failure.
  await grantDailyLoginBonus(user.id, user.email);

  const userProgress = await prisma.userProgress.findUnique({
    where: { userId: user.id },
  });

  // XP economy fields (additive): level window, streak bonus, today's double
  // XP, coins, power-ups / Pro pass, weekly XP, league, level unlocks.
  let economy: EconomySummary | null = null;
  try {
    economy = await buildEconomySummary(user.id, userProgress);
  } catch (err) {
    console.error("[getProgress] economy summary failed", err);
  }
  const flat = economy
    ? {
        levelStartXp: economy.levelStartXp,
        nextLevelThreshold: economy.nextLevelThreshold,
        xpIntoLevel: economy.xpIntoLevel,
        xpToNextLevel: economy.xpToNextLevel,
        streakBonusPct: economy.streakBonusPct,
        doubleXpAvailableToday: economy.doubleXpToday.available,
        weeklyXp: economy.weeklyXp,
        economy,
      }
    : {};

  if (!userProgress) {
    return res.json({
      success: true,
      data: {
        id: null, userId: user.id, userEmail: user.email,
        totalQuizzesTaken: 0, totalQuestionsAnswered: 0, totalCorrectAnswers: 0,
        overallAccuracy: 0, currentXp: 0, level: 1, coins: 0, badges: [],
        topicProgress: {}, lastActive: new Date().toISOString(),
        currentStreak: 0, maxStreak: 0,
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        ...flat,
      },
    });
  }

  res.json({ success: true, data: { ...userProgress, ...flat } });
};

// ─── Power-Ups ──────────────────────────────────────────────

/** GET /user/power-ups — list active + available power-ups */
export const getPowerUps = async (req: Request, res: Response) => {
  const user = req.user as { id: string };
  const now = new Date();

  const [userPowerUps, userProgress] = await Promise.all([
    prisma.userPowerUp.findMany({
      where: { userId: user.id, powerUpId: DOUBLE_XP_POWER_UP_ID, expiresAt: { gt: now } },
    }),
    prisma.userProgress.findUnique({
      where: { userId: user.id },
      select: { coins: true },
    }),
  ]);

  const details = AVAILABLE_POWER_UPS["double-xp"];
  const activePowerUps = userPowerUps.map((pu) => ({
    ...pu,
    name: details.name,
    description: details.description,
    effect: details.effect,
    secondsLeft: Math.max(0, Math.floor((pu.expiresAt.getTime() - now.getTime()) / 1000)),
  }));

  res.json({
    success: true,
    data: {
      activePowerUps,
      availablePowerUps: Object.values(AVAILABLE_POWER_UPS),
      coins: userProgress?.coins || 0,
    },
  });
};

/** POST /user/power-ups — buy + start Double XP (same purchase as POST /shop/purchase). */
export const activatePowerUp = async (req: Request, res: Response) => {
  const user = req.user as { id: string };
  const { powerUpId } = req.body;

  if (!powerUpId || !["double-xp", DOUBLE_XP_POWER_UP_ID, "double_xp_30"].includes(powerUpId)) {
    return res.status(400).json({ success: false, message: "Invalid power-up ID" });
  }

  try {
    const purchase = await purchaseItem(user.id, "double_xp_30", `powerup-${randomUUID()}`);
    const powerUp = AVAILABLE_POWER_UPS["double-xp"];
    return res.json({
      success: true,
      data: {
        activatedPowerUp: { powerUpId: DOUBLE_XP_POWER_UP_ID, name: powerUp.name, description: powerUp.description, effect: powerUp.effect, ...purchase.effect },
        remainingCoins: purchase.coins,
      },
      message: `${powerUp.name} activated successfully!`,
    });
  } catch (err) {
    if (err instanceof ShopError) {
      return res.status(err.status).json({ success: false, code: err.code, message: err.code === "INSUFFICIENT_COINS" ? "Not enough coins" : err.message });
    }
    throw err;
  }
};

/** PUT /user/power-ups — kept for old clients. Double XP is time-based: nothing to decrement. */
export const usePowerUp = async (req: Request, res: Response) => {
  const user = req.user as { id: string };
  const { powerUpId } = req.body;

  if (!powerUpId) {
    return res.status(400).json({ success: false, message: "Power-up ID is required" });
  }

  const powerUpRecord = await prisma.userPowerUp.findFirst({
    where: { userId: user.id, powerUpId: DOUBLE_XP_POWER_UP_ID, expiresAt: { gt: new Date() } },
  });

  if (!powerUpRecord) {
    return res.status(404).json({ success: false, message: "Power-up not found or not active" });
  }

  res.json({
    success: true,
    data: { powerUp: powerUpRecord },
    message: "Power-up is time-based and doesn't need to be decremented.",
  });
};

// ─── Content Limits ─────────────────────────────────────────

/** POST /user/content-limits — check free-plan content limits */
export const getContentLimits = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string };
  const { contentType } = req.body;

  if (!["COURSE", "QUIZ"].includes(contentType)) {
    return res.status(400).json({ success: false, message: "Invalid content type. Must be COURSE or QUIZ" });
  }

  // One set of limits everywhere: config/freeTierLimits.ts (5 courses, 100
  // quiz QUESTIONS, lifetime) plus any allowance bought in the coin shop —
  // the same numbers utils/usageUtils.ts enforces.
  const stats = await getUserUsageStats(user.id);
  const count = contentType === "COURSE" ? stats.coursesGenerated : stats.quizQuestionsGenerated;
  const remainingRaw = contentType === "COURSE" ? stats.remainingCourses : stats.remainingQuizQuestions;
  const limit = stats.isPro ? null : (contentType === "COURSE" ? stats.maxCourses : stats.maxQuizQuestions) ?? null;
  const remaining = Number.isFinite(remainingRaw) ? remainingRaw : null;

  res.json({
    success: true,
    contentType,
    // limit / remaining are null for Pro (unlimited). QUIZ counts questions.
    usage: { count, limit, remaining, unlimited: stats.isPro, unit: contentType === "COURSE" ? "courses" : "questions" },
  });
};