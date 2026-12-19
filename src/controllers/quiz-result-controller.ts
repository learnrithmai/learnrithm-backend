/**
 * Quiz Result Controller
 *
 * Handles quiz result CRUD and course recommendation generation:
 *  POST /quiz/save-result                   — save solo quiz result with analysis + dedup
 *  GET  /quiz/results                       — list user's quiz results
 *  POST /quiz/results                       — create a bare quiz result (no side-effects)
 *  POST /quiz/generate-personalized-course  — generate course from failed concepts
 *  POST /quiz/generate-progressive-course   — fire-and-forget progressive course generation
 *  GET  /quiz/recommendation/:quizResultId  — recommendation status by quiz result ID
 *  GET  /quiz/recommendation/by-topic/:topic — recommendation status by topic (polled)
 */

import { Request, Response } from "express";
import prisma from "@/config/db/prisma";
import { z } from "zod";
import {
  startRecommendationCourse,
  expireStaleRecommendations,
  isRecommendationStale,
  STALE_RECOMMENDATION_ERROR,
} from "@/services/course/recommendationCourse";
import logger from "@/utils/chalkLogger";
import { recordEvent } from "@/services/activityService";
import { ActivityEventType } from "@/notifications/constants";
import { emitQuizEvidence } from "@/services/mastery/learningEventWiring";
import { notifyQuizGenerated } from "@/services/oneSignalService";
import {
  calculateQuizXPAward,
  rollLuckyXp,
  xpForLevel,
} from "@/utils/xpLeveling";
import { advanceDayStreak } from "@/utils/streakEngine";
import {
  sendXpNotification,
  sendStreakExtendedNotification,
} from "@/services/expoNotificationService";
import { applyDailyTask } from "@/controllers/daily-task-controller";
import { runAwardTransaction, awardXp, XpAwardResult } from "@/services/xp/awardXp";
import { claimQuizSave, QuizInputError, reconcileSoloQuiz } from "@/services/xp/quizSaveGuard";
import { correctnessFromQuestions } from "@/services/xp/xpMath";
import { onStreakAdvanced } from "@/services/xp/streakRewards";

// ─── Validation Schemas ────────────────────────────────────────

/** Keep only well-formed resources, as the QuizAnalysis schema expects. */
function toRecommendedResources(value: unknown): { title: string; type: string; description: string }[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((r): r is Record<string, unknown> => !!r && typeof r === "object")
    .map((r) => ({
      title: String(r.title ?? "").slice(0, 300),
      type: String(r.type ?? "article").slice(0, 40),
      description: String(r.description ?? "").slice(0, 1000),
    }))
    .filter((r) => r.title)
    .slice(0, 10);
}

const SaveQuizResultSchema = z.object({
  topic: z.string().min(1),
  score: z.number().int().min(0),
  totalQuestions: z.number().int().min(1),
  timeSpent: z.number().int().optional().default(0),
  questions: z.array(z.any()).min(1),
  analysis: z
    .object({
      bestTopics: z.array(z.string()).optional().default([]),
      needsImprovement: z.array(z.string()).optional().default([]),
      aiSuggestions: z.array(z.string()).optional().default([]),
      detailedAnalysis: z.string().optional().default(""),
      strengthsAnalysis: z.string().optional().default(""),
      recommendedResources: z.any().optional(),
      modelUsed: z.string().optional(),
    })
    .optional(),
});

const CreateQuizResultSchema = z.object({
  topic: z.string().min(1),
  subtopics: z.array(z.string()).optional().default([]),
  questions: z.array(z.any()).min(1),
  score: z.number().int().min(0),
  totalQuestions: z.number().int().min(1),
  accuracy: z.number().optional(),
  timeSpent: z.number().int().optional(),
  completed: z.boolean().optional().default(true),
});

const GeneratePersonalizedCourseSchema = z.object({
  quizResultId: z.string().optional(),
  topic: z.string().min(1),
  failedQuestions: z.array(z.any()).optional().default([]),
  educationLevel: z.string().optional().default("intermediate"),
});

const GenerateProgressiveCourseSchema = z.object({
  topic: z.string().min(1),
  failedQuestions: z
    .array(
      z.object({
        id: z.any().optional(),
        question: z.string().optional(),
        userAnswer: z.string().optional(),
        correctAnswer: z.string().optional(),
        explanation: z.string().optional(),
      })
    )
    .min(1),
  educationLevel: z.string().optional().default("intermediate"),
});

// ─── Helpers ───────────────────────────────────────────────────

function getUser(req: Request): { id: string; email: string } {
  const user = req.user as { id?: string; email?: string } | undefined;
  return {
    id: user?.id || "anonymous",
    email: user?.email || "",
  };
}

/**
 * Convert a Prisma BigInt field to a JS number for xpLeveling math,
 * capping at MAX_SAFE_INTEGER so an absurd BigInt never becomes Infinity.
 */
function toSafeNumber(b: bigint | number | null | undefined): number {
  if (b === null || b === undefined) return 0;
  const n = Number(b);
  if (!Number.isFinite(n)) return Number.MAX_SAFE_INTEGER;
  return Math.min(n, Number.MAX_SAFE_INTEGER);
}

/** Local-midnight of the given date (or today if omitted). Day-streak boundary. */
function startOfDay(d: Date = new Date()): Date {
  const s = new Date(d);
  s.setHours(0, 0, 0, 0);
  return s;
}

function identifyFailedQuestions(
  questions: Record<string, unknown>[]
): { failedQuestionIds: string[]; failedConcepts: Record<string, unknown>[] } {
  const failedQuestionIds: string[] = [];
  const failedConcepts: Record<string, unknown>[] = [];

  questions.forEach((q, idx) => {
    const userAnswer = (q?.userAnswer ?? q?.selectedAnswer) as string | undefined;
    const correctAnswer = q?.correctAnswer as string | undefined;
    const isCorrect =
      userAnswer &&
      correctAnswer &&
      String(userAnswer).trim() === String(correctAnswer).trim();

    if (!isCorrect) {
      failedQuestionIds.push(String(q.id || idx));
      // QuizResultFailedConcepts (composite) requires non-null question/explanation —
      // sanitize client input so a missing field can never 500 the whole save.
      failedConcepts.push({
        id: q.id ?? idx,
        question: typeof q.question === "string" && q.question ? q.question : `Question ${idx + 1}`,
        correctAnswer: typeof q.correctAnswer === "string" ? q.correctAnswer : null,
        userAnswer:
          (typeof (q.userAnswer ?? q.selectedAnswer) === "string" ? (q.userAnswer ?? q.selectedAnswer) : null) as string | null,
        explanation: typeof q.explanation === "string" && q.explanation ? q.explanation : "",
      });
    }
  });

  return { failedQuestionIds, failedConcepts };
}

// ─── Handlers ──────────────────────────────────────────────────

export { SaveQuizResultSchema };
export type SaveQuizResultInput = z.infer<typeof SaveQuizResultSchema>;

/** Same user + topic + score + total saved within the 10s dedup window. */
export class DuplicateQuizSaveError extends Error {
  constructor() {
    super("Result already saved recently");
    this.name = "DuplicateQuizSaveError";
  }
}

export interface SoloQuizSaveOutcome {
  quizResultId: string;
  score: number;
  totalQuestions: number;
  accuracy: number;
  reward: {
    xpEarned: number;
    coinsGained: number;
    leveledUp: boolean;
    newLevel: number;
    nextLevelThreshold: number;
    breakdown: unknown;
    balance: number;
    skipped: boolean;
    /** Why nothing was paid, when skipped. */
    reason?: "repeat_content";
    /** The full award (multipliers, soft cap, coins, level); null when nothing was paid. */
    award?: XpAwardResult | null;
  };
}

/**
 * Save a solo quiz result — the one write path for POST /quiz/save-result and
 * the MCP connector's submit_quiz_answers tool. Includes:
 * - Deduplication (same user + topic + score within 10s window) → throws
 *   DuplicateQuizSaveError
 * - QuizResult creation with linked QuizAnalysis, idempotent XP/coins grant,
 *   day-streak advance and aggregate counters (one transaction)
 * - Fire-and-forget notifications, activity event, mastery evidence, daily
 *   tasks and personalized course generation for failed concepts
 *
 * `activityMetadata` is merged into the QUIZ_COMPLETED activity event (the
 * MCP connector tags the chatbot it came from).
 */
export async function persistSoloQuizResult(
  user: { id: string; email: string },
  input: SaveQuizResultInput,
  options: { activityMetadata?: Record<string, unknown> } = {}
): Promise<SoloQuizSaveOutcome> {
  const body = { ...input };
  // Server-authoritative score: the total is the number of questions sent
  // (capped), the score is counted from them. Throws QuizInputError (400).
  const reconciled = reconcileSoloQuiz({ score: body.score, totalQuestions: body.totalQuestions, questions: body.questions });
  body.score = reconciled.score;
  body.totalQuestions = reconciled.totalQuestions;

  const accuracy =
    body.totalQuestions > 0
      ? Math.round((body.score / body.totalQuestions) * 10000) / 100
      : 0;

  // Durable duplicate guard (all instances): the same questions + answers
  // again within a minute is a double submit (409); within the repay window
  // it is saved but pays nothing.
  const claim = await claimQuizSave(user.id, body.topic, body.questions);
  if (claim.verdict === "duplicate") throw new DuplicateQuizSaveError();
  const payXp = claim.verdict === "pay";

  const { failedQuestionIds, failedConcepts } = identifyFailedQuestions(
    body.questions as Record<string, unknown>[]
  );

  // Create QuizResult + optional QuizAnalysis + grant XP, all in one transaction.
  // XP grant is idempotent on (source='quiz', sourceId=quizResult.id) — a retried
  // save will find the prior XpEvent and skip re-granting, returning the prior reward.
  const userRow = await prisma.user.findUnique({
    where: { id: user.id },
    select: { timezone: true },
  });
  const timezone = userRow?.timezone ?? null;

  // Timeout: this transaction writes QuizResult + QuizAnalysis + XP/streak
  // rows across several collections; under load it can exceed Mongo's default
  // 5s interactive-transaction window and 500 the whole quiz save. 30s keeps
  // the atomicity guarantee without the spurious failures.
  let txn;
  try {
  txn = await runAwardTransaction(async (tx, effects) => {
    const result = await tx.quizResult.create({
      data: {
        userId: user.id,
        userEmail: user.email,
        topic: body.topic,
        subtopics: [],
        questions: body.questions,
        score: body.score,
        totalQuestions: body.totalQuestions,
        accuracy,
        timeSpent: body.timeSpent ?? null,
        completed: true,
        failedQuestionIds,
        failedConcepts: failedConcepts.length > 0 ? JSON.parse(JSON.stringify(failedConcepts)) : undefined,
        createdAt: new Date(),
      },
    });

    // Create linked QuizAnalysis if analysis data was provided
    if (body.analysis) {
      await tx.quizAnalysis.create({
        data: {
          quizResultId: result.id,
          bestTopics: body.analysis.bestTopics,
          needsImprovement: body.analysis.needsImprovement,
          aiSuggestions: body.analysis.aiSuggestions,
          detailedAnalysis: body.analysis.detailedAnalysis,
          strengthsAnalysis: body.analysis.strengthsAnalysis,
          // The schema stores a list of { title, type, description }; the
          // old `?? {}` default wrote an object and failed the create.
          recommendedResources: toRecommendedResources(body.analysis.recommendedResources),
          modelUsed: body.analysis.modelUsed ?? null,
          // Required by the schema. It was never set, so every save that
          // carried an analysis failed with a 500 and nothing was stored.
          generatedAt: new Date(),
        } as any,
      });
    }

    // ── Idempotency: skip XP grant if this quiz already paid out ──
    const existingEvent = await tx.xpEvent.findFirst({
      where: { source: "quiz", sourceId: result.id },
    });
    if (existingEvent) {
      const existingReward = await tx.quizReward.findUnique({
        where: { quizResultId: result.id },
      });
      return {
        quizResult: result,
        reward: {
          xpEarned: toSafeNumber(existingEvent.amount),
          coinsGained: toSafeNumber(existingReward?.coinsEarned ?? 0),
          leveledUp: false,
          newLevel: 0,
          nextLevelThreshold: 0,
          breakdown: {},
          balance: toSafeNumber(existingEvent.balanceAfter),
          skipped: true as const,
          award: null,
        },
        streakAdvance: null,
      };
    }

    // The same quiz content was already paid inside the repay window: keep
    // the result, pay nothing, leave the lifetime counters alone.
    if (!payXp) {
      return {
        quizResult: result,
        reward: {
          xpEarned: 0,
          coinsGained: 0,
          leveledUp: false,
          newLevel: 0,
          nextLevelThreshold: 0,
          breakdown: {},
          balance: 0,
          skipped: true as const,
          reason: "repeat_content" as const,
          award: null,
        },
        streakAdvance: null,
      };
    }

    // ── Load UserProgress (create default row if the user has none) ──
    const progress = await tx.userProgress.upsert({
      where: { userId: user.id },
      create: {
        userId: user.id,
        userEmail: user.email,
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
        badges: [],
        lastActive: startOfDay(),
        topicProgress: {},
      },
      update: {},
    });

    const prevStreak = toSafeNumber(progress.currentStreak);

    const award = calculateQuizXPAward(
      {
        accuracy,
        totalQuestions: body.totalQuestions,
        correctAnswers: body.score,
        timeSpent: body.timeSpent ?? 0,
        currentStreak: prevStreak,
        isPerfectScore: accuracy >= 100,
        firstAttemptCount: 0, // solo-quiz path doesn't track first-attempt correctness
      },
      { luckyXp: rollLuckyXp() }
    );

    // ── Day-based streak via the shared streakEngine (timezone-aware) ──
    // Replaces the inline today/yesterday comparison so the streak honors the
    // user's LOCAL midnight (User.timezone), consumes Streak Freezes, and
    // records a break (lastBrokenStreak/streakBrokenAt) for paid restore.
    const streakAdvance = advanceDayStreak({
      prevStreak,
      prevMaxStreak: toSafeNumber(progress.maxStreak),
      lastActive: progress.lastActive ?? null,
      timezone,
      freezeCount: progress.streakFreezeCount ?? 0,
    });

    // ── Recompute aggregate counters ──
    const prevTotalQuizzes = toSafeNumber(progress.totalQuizzesTaken);
    const prevTotalQ = toSafeNumber(progress.totalQuestionsAnswered);
    const prevTotalCorrect = toSafeNumber(progress.totalCorrectAnswers);
    const newTotalQ = prevTotalQ + body.totalQuestions;
    const newTotalCorrect = prevTotalCorrect + body.score;
    const newAccuracy = newTotalQ > 0 ? (newTotalCorrect / newTotalQ) * 100 : accuracy;

    // ── One award function: streak bonus, first-session 2x, double XP, combo,
    //    daily soft cap, coins and both ledger rows (services/xp/awardXp). The
    //    counters + streak ride in the same UserProgress update. ──
    const xpAward = await awardXp(
      {
        userId: user.id,
        source: "quiz",
        sourceId: result.id,
        baseXp: award.baseTotal,
        answers: correctnessFromQuestions(body.questions),
        luckyXp: award.breakdown.lucky,
        meta: { rubric: award.breakdown },
      },
      {
        tx,
        effects,
        skipIdempotencyCheck: true,
        progress,
        timezone,
        streakDays: streakAdvance.newStreak,
        extraProgressData: {
          totalQuizzesTaken: BigInt(prevTotalQuizzes + 1),
          totalQuestionsAnswered: BigInt(newTotalQ),
          totalCorrectAnswers: BigInt(newTotalCorrect),
          overallAccuracy: newAccuracy,
          currentStreak: BigInt(streakAdvance.newStreak),
          maxStreak: BigInt(streakAdvance.newMaxStreak),
          lastActive: streakAdvance.newLastActive,
          ...(streakAdvance.freezesConsumed > 0
            ? { streakFreezeCount: { decrement: streakAdvance.freezesConsumed } }
            : {}),
          ...(streakAdvance.broke
            ? {
                lastBrokenStreak: BigInt(streakAdvance.previousStreak),
                streakBrokenAt: new Date(),
              }
            : {}),
        },
      }
    );

    const badgesEarned = xpAward.level.leveledUp ? [`Level ${xpAward.level.after}`] : [];
    await tx.quizReward.create({
      data: {
        quizResultId: result.id,
        xpEarned: BigInt(xpAward.xp),
        coinsEarned: BigInt(xpAward.coins),
        badgesEarned,
        awardedAt: new Date(),
      },
    });

    return {
      quizResult: result,
      reward: {
        xpEarned: xpAward.xp,
        coinsGained: xpAward.coins,
        leveledUp: xpAward.level.leveledUp,
        newLevel: xpAward.level.after,
        nextLevelThreshold: xpAward.level.nextLevelThreshold,
        // Legacy rubric lines (correct / accuracy tier / speed …), with the
        // streak multiplier that was actually applied.
        breakdown: { ...award.breakdown, streakMultiplier: xpAward.breakdown.streakMultiplier },
        balance: xpAward.level.totalXp,
        skipped: false as const,
        // Full award for the client to animate (multipliers, coins, level).
        award: xpAward,
      },
      streakAdvance,
    };
  }, { timeout: 30_000, maxWait: 15_000 });
  } catch (err) {
    await claim.release();
    throw err;
  }

  // Fire-and-forget: send quiz completion notification
  notifyQuizGenerated(user.id, txn.quizResult.id, body.topic).catch((error) => {
    logger.warn('[QuizResult] Failed to send quiz notification:', error);
  });

  // Fire-and-forget: record the qualifying learning event for the engine
  // (preferred-hour learning, re-engagement reset, personalization).
  recordEvent({
    userId: user.id,
    eventType: ActivityEventType.QUIZ_COMPLETED,
    entityId: txn.quizResult.id,
    entityType: "quiz",
    metadata: { topic: body.topic, score: Number(txn.quizResult.score), ...options.activityMetadata },
  }).catch((error) => logger.warn('[QuizResult] activity event failed:', error));

  // ── Professor Jerry: per-question LearningEvidence (fire-and-forget) ──
  void emitQuizEvidence({
    userId: user.id,
    quizResultId: txn.quizResult.id,
    topic: body.topic,
    questions: Array.isArray(body.questions) ? body.questions : [],
  }).catch(() => { /* substrate never blocks the quiz save */ });

  // Fire-and-forget: XP / level-up push (only on level-up or a big ≥100 XP haul)
  if (!txn.reward.skipped && (txn.reward.leveledUp || txn.reward.xpEarned >= 100)) {
    sendXpNotification(user.id, {
      xpEarned: txn.reward.xpEarned,
      leveledUp: txn.reward.leveledUp,
      newLevel: txn.reward.newLevel,
    }).catch((error) => {
      logger.warn('[QuizResult] XP notification failed:', error);
    });
  }

  // Fire-and-forget: streak-extended / milestone push
  if (!txn.reward.skipped && txn.streakAdvance?.extended) {
    onStreakAdvanced(user.id, txn.streakAdvance);
    sendStreakExtendedNotification(user.id, {
      newStreak: txn.streakAdvance.newStreak,
      previousStreak: txn.streakAdvance.previousStreak,
      isMilestone: txn.streakAdvance.isMilestone,
    }).catch((error) => {
      logger.warn('[QuizResult] Streak notification failed:', error);
    });
  }

  // Fire-and-forget: generate personalized course from failed concepts
  if (failedConcepts.length >= 2) {
    triggerCourseGeneration(user, body.topic, failedConcepts, txn.quizResult.id).catch(
      (err) =>
        logger.warn(
          "QuizResult",
          `Background course gen failed for ${txn.quizResult.id}: ${err}`
        )
    );
  }

  // Best-effort: auto-complete daily tasks server-side (anti-cheat — clients can
  // no longer tap to complete; the task completes when the action actually
  // happens). `complete_quiz` always; `get_80_percent` when accuracy ≥ 80%.
  // Sequential to avoid parallel read-modify-write races on UserProgress.
  // Idempotent (once/day), wrapped in try/catch so a task error never fails
  // the quiz save.
  (async () => {
    try {
      await applyDailyTask(user.id, "complete_quiz");
      if (accuracy >= 80) {
        await applyDailyTask(user.id, "get_80_percent");
      }
    } catch (err) {
      logger.warn("[QuizResult] Daily task auto-complete failed:", err);
    }
  })();

  return {
    quizResultId: txn.quizResult.id,
    score: body.score,
    totalQuestions: body.totalQuestions,
    accuracy,
    reward: txn.reward,
  };
}

/**
 * GET /quiz/results/:id
 *
 * One of the learner's own quiz results, with its analysis and reward — the
 * web app's single-result page (/dashboard/quiz/result/:id), which the MCP
 * connector links to. Someone else's id answers 404, same as a missing one.
 */
export const getQuizResult = async (req: Request, res: Response): Promise<void> => {
  const user = getUser(req);
  const { id } = req.params;
  if (!/^[a-f0-9]{24}$/i.test(id)) {
    res.status(400).json({ success: false, error: "Invalid quiz result id" });
    return;
  }
  const quizResult = await prisma.quizResult.findFirst({
    where: { id, userId: user.id },
    include: { analysis: true, reward: true },
  });
  if (!quizResult) {
    res.status(404).json({ success: false, error: "Quiz result not found" });
    return;
  }
  res.json({ success: true, quizResult });
};

/**
 * POST /quiz/save-result
 *
 * Save a solo quiz result with optional analysis (see persistSoloQuizResult).
 */
export const saveQuizResult = async (
  req: Request,
  res: Response
): Promise<void> => {
  const user = getUser(req);
  const body = SaveQuizResultSchema.parse(req.body);

  let outcome: SoloQuizSaveOutcome;
  try {
    outcome = await persistSoloQuizResult(user, body);
  } catch (error) {
    if (error instanceof DuplicateQuizSaveError) {
      res.status(409).json({ error: error.message });
      return;
    }
    if (error instanceof QuizInputError) {
      res.status(400).json({ success: false, error: error.message, code: "VALIDATION_ERROR" });
      return;
    }
    throw error;
  }

  res.json({
    success: true,
    message: "Saved",
    quizResult: {
      id: outcome.quizResultId,
      score: outcome.score,
      total: outcome.totalQuestions,
      accuracy: outcome.accuracy,
    },
    xpEarned: outcome.reward.xpEarned,
    coinsGained: outcome.reward.coinsGained,
    leveledUp: outcome.reward.leveledUp,
    newLevel: outcome.reward.newLevel,
    nextLevelThreshold: outcome.reward.nextLevelThreshold,
    breakdown: outcome.reward.breakdown,
    balance: outcome.reward.balance,
    // The full award (multipliers, first-session 2×, streak, soft cap, coins,
    // level), as quiz-flow / study / live return it. Legacy fields above stay.
    reward: { award: outcome.reward.award ?? null, skipped: outcome.reward.skipped, reason: outcome.reward.reason ?? null },
  });
};

/**
 * GET /quiz/results
 *
 * List quiz results for the authenticated user, ordered by newest first.
 */
export const getQuizResults = async (
  req: Request,
  res: Response
): Promise<void> => {
  const user = getUser(req);

  const quizResults = await prisma.quizResult.findMany({
    where: { userId: user.id },
    orderBy: { createdAt: "desc" },
    include: { analysis: true },
  });

  res.json({ success: true, quizResults });
};

/**
 * GET /quiz/dashboard
 *
 * Optimized list of quiz results for dashboard (lightweight, limited).
 */
export const getDashboardQuizResults = async (
  req: Request,
  res: Response
): Promise<void> => {
  const user = getUser(req);
  const limit = parseInt(req.query.limit as string) || 10;

  const quizResults = await prisma.quizResult.findMany({
    where: { userId: user.id },
    select: {
      id: true,
      topic: true,
      score: true,
      totalQuestions: true,
      accuracy: true,
      createdAt: true,
      completed: true,
      // Exclude heavy questions and analysis fields
    },
    orderBy: { createdAt: "desc" },
    take: limit,
  });

  res.json({ success: true, quizResults });
};

/**
 * POST /quiz/results
 *
 * Create a bare quiz result without analysis or side-effects.
 * Simpler alternative to saveQuizResult.
 */
export const createQuizResult = async (
  req: Request,
  res: Response
): Promise<void> => {
  const user = getUser(req);
  const body = CreateQuizResultSchema.parse(req.body);

  const accuracy =
    body.accuracy ??
    (body.totalQuestions > 0
      ? Math.round((body.score / body.totalQuestions) * 10000) / 100
      : 0);

  const { failedQuestionIds } = identifyFailedQuestions(
    body.questions as Record<string, unknown>[]
  );

  const quizResult = await prisma.quizResult.create({
    data: {
      userId: user.id,
      userEmail: user.email,
      topic: body.topic,
      subtopics: body.subtopics,
      questions: body.questions,
      score: body.score,
      totalQuestions: Number(body.totalQuestions),
      accuracy,
      timeSpent: Number(body.timeSpent ?? 0),
      completed: body.completed,
      failedQuestionIds,
      createdAt: new Date(),
    },
  });

  res.json({ success: true, quizResult });
};

/**
 * POST /quiz/generate-personalized-course
 *
 * Generate a course targeting failed concepts from a quiz.
 * Creates a QuizCourseRecommendation and starts async generation.
 */
export const generatePersonalizedCourse = async (
  req: Request,
  res: Response
): Promise<void> => {
  const user = getUser(req);
  const body = GeneratePersonalizedCourseSchema.parse(req.body);

  // Dedup: skip if a recommendation is already pending/generating for this user + topic
  await expireStaleRecommendations(user.id, body.topic);
  const existing = await prisma.quizCourseRecommendation.findFirst({
    where: {
      userId: user.id,
      quizTopic: body.topic,
      status: { in: ["pending", "generating"] },
    },
    orderBy: { createdAt: "desc" },
  });

  if (existing) {
    res.json({
      success: true,
      message: "Course generation already in progress",
      recommendationId: existing.id,
    });
    return;
  }

  // Create recommendation record (explicit timestamps — schema also has @default(now()), but never rely on that alone on MongoDB)
  const now = new Date();
  const recommendation = await prisma.quizCourseRecommendation.create({
    data: {
      quizResultId: body.quizResultId || "000000000000000000000000",
      quizTopic: body.topic,
      userId: user.id,
      userEmail: user.email,
      status: "generating",
      createdAt: now,
      updatedAt: now,
      generationStarted: now,
    },
  });

  // Build subtopic from failed questions
  const failedSummary = body.failedQuestions
    .map(
      (q: Record<string, unknown>) =>
        q.question || q.correctAnswer || "Unknown concept"
    )
    .slice(0, 5)
    .join(", ");

  const subtopic = `Review: ${failedSummary}`.slice(0, 200);

  // Start async course generation
  void startRecommendationCourse({
    recommendationId: recommendation.id,
    user: { id: user.id, email: user.email },
    topic: body.topic,
    subtopic,
    educationLevel: body.educationLevel,
    tag: "PersonalizedCourse",
  });

  res.status(202).json({
    success: true,
    recommendationId: recommendation.id,
    message: "Course generation started",
  });
};

/**
 * POST /quiz/generate-progressive-course
 *
 * Fire-and-forget progressive course generation triggered mid-quiz
 * when the user gets ≥2 questions wrong. Returns immediately.
 */
export const generateProgressiveCourse = async (
  req: Request,
  res: Response
): Promise<void> => {
  const user = getUser(req);
  const body = GenerateProgressiveCourseSchema.parse(req.body);

  // Dedup: skip if already generating for this user + topic
  await expireStaleRecommendations(user.id, body.topic);
  const existing = await prisma.quizCourseRecommendation.findFirst({
    where: {
      userId: user.id,
      quizTopic: body.topic,
      status: { in: ["pending", "generating"] },
    },
    orderBy: { createdAt: "desc" },
  });

  if (existing) {
    res.json({
      success: true,
      message: "Generation already in progress",
    });
    return;
  }

  // Create recommendation record (explicit timestamps — schema also has @default(now()), but never rely on that alone on MongoDB)
  const now = new Date();
  const recommendation = await prisma.quizCourseRecommendation.create({
    data: {
      quizResultId: "000000000000000000000000", // No result yet — mid-quiz
      quizTopic: body.topic,
      userId: user.id,
      userEmail: user.email,
      status: "generating",
      createdAt: now,
      updatedAt: now,
      generationStarted: now,
    },
  });

  // Build subtopic from failed questions
  const failedSummary = body.failedQuestions
    .map((q) => q.question || q.correctAnswer || "Unknown concept")
    .filter(Boolean)
    .slice(0, 5)
    .join(", ");

  const subtopic = `Review: ${failedSummary}`.slice(0, 200);

  void startRecommendationCourse({
    recommendationId: recommendation.id,
    user: { id: user.id, email: user.email },
    topic: body.topic,
    subtopic,
    educationLevel: body.educationLevel,
    tag: "ProgressiveCourse",
  });

  res.json({ success: true, message: "Progressive course generation started" });
};

/**
 * GET /quiz/recommendation/:quizResultId
 *
 * Get recommendation status by quiz result ID.
 */
export const getRecommendation = async (
  req: Request,
  res: Response
): Promise<void> => {
  const user = getUser(req);
  const { quizResultId } = req.params;

  const recommendation = await prisma.quizCourseRecommendation.findFirst({
    where: {
      quizResultId,
      userId: user.id,
    },
    orderBy: { createdAt: "desc" },
  });

  if (!recommendation) {
    res.json({
      success: true,
      data: { status: "not_found" },
    });
    return;
  }

  // A record still "generating" long after it started will never finish
  // (restart / lost job): report it failed so the client stops polling.
  if (isRecommendationStale(recommendation)) {
    await prisma.quizCourseRecommendation
      .update({
        where: { id: recommendation.id },
        data: {
          status: "failed",
          errorMessage: STALE_RECOMMENDATION_ERROR,
          generationCompleted: new Date(),
          updatedAt: new Date(),
        },
      })
      .catch(() => { });
    recommendation.status = "failed";
    recommendation.errorMessage = STALE_RECOMMENDATION_ERROR;
  }

  // If completed and has courseId, fetch the course summary
  let course = null;
  if (recommendation.status === "completed" && recommendation.courseId) {
    course = await prisma.course.findUnique({
      where: { id: recommendation.courseId },
      select: {
        id: true,
        title: true,
        mainTopic: true,
        subtopic: true,
        createdAt: true,
      },
    });
  }

  res.json({
    success: true,
    data: {
      status: recommendation.status,
      recommendationId: recommendation.id,
      course,
      errorMessage: recommendation.status === "failed" ? recommendation.errorMessage : undefined,
    },
  });
};

/**
 * GET /quiz/recommendation/by-topic/:topic
 *
 * Get the most recent recommendation for a user + topic.
 * Polled every 3s by the Frontend until status is "completed" or "failed".
 */
export const getRecommendationByTopic = async (
  req: Request,
  res: Response
): Promise<void> => {
  const user = getUser(req);
  const topic = decodeURIComponent(req.params.topic);

  const recommendation = await prisma.quizCourseRecommendation.findFirst({
    where: {
      userId: user.id,
      quizTopic: topic,
    },
    orderBy: { createdAt: "desc" },
  });

  if (!recommendation) {
    res.json({
      success: true,
      data: { status: "not_found" },
    });
    return;
  }

  // A record still "generating" long after it started will never finish
  // (restart / lost job): report it failed so the client stops polling.
  if (isRecommendationStale(recommendation)) {
    await prisma.quizCourseRecommendation
      .update({
        where: { id: recommendation.id },
        data: {
          status: "failed",
          errorMessage: STALE_RECOMMENDATION_ERROR,
          generationCompleted: new Date(),
          updatedAt: new Date(),
        },
      })
      .catch(() => { });
    recommendation.status = "failed";
    recommendation.errorMessage = STALE_RECOMMENDATION_ERROR;
  }

  // If completed and has courseId, fetch the course summary
  let course = null;
  if (recommendation.status === "completed" && recommendation.courseId) {
    course = await prisma.course.findUnique({
      where: { id: recommendation.courseId },
      select: {
        id: true,
        title: true,
        mainTopic: true,
        subtopic: true,
        createdAt: true,
      },
    });
  }

  res.json({
    success: true,
    data: {
      status: recommendation.status,
      recommendationId: recommendation.id,
      course,
      errorMessage: recommendation.status === "failed" ? recommendation.errorMessage : undefined,
    },
  });
};

// ─── Internal Helpers ──────────────────────────────────────────

/**
 * Fire-and-forget course generation from failed quiz concepts.
 * Called after saving a quiz result with ≥2 failed questions.
 */
async function triggerCourseGeneration(
  user: { id: string; email: string },
  topic: string,
  failedConcepts: Record<string, unknown>[],
  quizResultId: string
): Promise<void> {
  // Dedup: skip if already generating
  await expireStaleRecommendations(user.id, topic);
  const existing = await prisma.quizCourseRecommendation.findFirst({
    where: {
      userId: user.id,
      quizTopic: topic,
      status: { in: ["pending", "generating"] },
    },
  });
  if (existing) return;

  const now = new Date();
  const recommendation = await prisma.quizCourseRecommendation.create({
    data: {
      quizResultId,
      quizTopic: topic,
      userId: user.id,
      userEmail: user.email,
      status: "generating",
      createdAt: now,
      updatedAt: now,
      generationStarted: now,
    },
  });

  const failedSummary = failedConcepts
    .map((c) => c.question || c.correctAnswer || "Unknown concept")
    .slice(0, 5)
    .join(", ");

  const subtopic = `Review: ${failedSummary}`.slice(0, 200);
  void startRecommendationCourse({
    recommendationId: recommendation.id,
    user: { id: user.id, email: user.email },
    topic: topic,
    subtopic,
    educationLevel: "intermediate",
    tag: "AutoCourseGen",
  });
}
