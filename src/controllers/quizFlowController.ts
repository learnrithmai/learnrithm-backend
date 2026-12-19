/**
 * Quiz Flow Controller
 *
 * Handles adaptive learning flow:
 * - getNextStep: Determines the next learning step based on user progress
 * - completeTopic: Marks a topic as completed and updates user progress
 */

import { Request, Response } from "express";
import prisma from "@/config/db/prisma";
import { z } from "zod";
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
import { recordEvent } from "@/services/activityService";
import { ActivityEventType } from "@/notifications/constants";
import { applyDailyTask } from "@/controllers/daily-task-controller";
import { runAwardTransaction, awardXp, XpAwardResult } from "@/services/xp/awardXp";
import { onStreakAdvanced } from "@/services/xp/streakRewards";
import { emitTopicCompletionEvidence } from "@/services/mastery/learningEventWiring";
import { XP_ECONOMY } from "@/config/xpEconomy";
import { courseLessonRefs, normalizeTitle } from "@/services/course/progressSync";

// ─── Validation Schemas ────────────────────────────────────────

const CompleteTopicSchema = z
  .object({
    topic: z.string().min(1, "Topic is required").max(300),
    subtopic: z.string().min(1, "Subtopic is required").max(300),
    /** The course this lesson belongs to. XP is paid only for a lesson of one of the learner's own courses. */
    courseId: z.string().regex(/^[a-f0-9]{24}$/i, "courseId must be a course id").optional(),
    quizScore: z.number().int().min(0).max(XP_ECONOMY.maxQuizQuestions),
    totalQuestions: z.number().int().min(1).max(XP_ECONOMY.maxQuizQuestions),
    /** Ignored: accuracy is computed from quizScore / totalQuestions. Kept for old clients. */
    accuracy: z.number().min(0).max(100).optional(),
    timeSpent: z.number().int().min(0).optional(),
    difficulty: z.enum(["easy", "medium", "hard"]).optional(),
  })
  .refine((v) => v.quizScore <= v.totalQuestions, { message: "quizScore cannot exceed totalQuestions", path: ["quizScore"] });

/**
 * The lesson this completion is for, when it is a real lesson of one of the
 * user's own courses; null otherwise (topic / subtopic are free text, so every
 * new string used to pay again).
 */
export async function verifiedCourseLesson(
  user: { id: string; email: string },
  courseId: string | undefined,
  subtopic: string
): Promise<{ courseId: string; lessonKey: string } | null> {
  if (!courseId) return null;
  const course = await prisma.course
    .findUnique({ where: { id: courseId }, select: { id: true, userEmail: true, userId: true, content: true, selectedSubtopics: true } })
    .catch(() => null);
  if (!course) return null;
  const owner = course.userEmail === user.email || (course.userId != null && String(course.userId) === user.id);
  if (!owner) return null;
  const key = normalizeTitle(subtopic);
  const lesson = courseLessonRefs(course.content, course.selectedSubtopics).find((r) => r.keys.includes(key));
  return lesson ? { courseId: course.id, lessonKey: normalizeTitle(lesson.title) } : null;
}

// ─── Types ─────────────────────────────────────────────────────

interface TopicProgress {
  completedTopics: string[];
  currentTopic?: string;
  currentSubtopic?: string;
  mastery: number;
  quizResults: string[];
  timeSpent: number;
}

interface User {
  id: string;
  email: string;
  name?: string;
}

interface NextStepResult {
  success: boolean;
  step: {
    type: "assessment" | "continue" | "review" | "practice" | "next_topic" | "level_up";
    topic?: string;
    subtopic?: string;
    message: string;
    metadata?: Record<string, unknown>;
  };
}

interface CompleteTopicResult {
  success: boolean;
  progress?: unknown;
  xpEarned?: number;
  coinsGained?: number;
  /** Full award breakdown (multipliers, coins, level before/after). */
  award?: unknown;
  leveledUp?: boolean;
  newLevel?: number;
  nextLevelThreshold?: number;
  nextStep?: string;
  awardWithheld?: { reason: "UNVERIFIED_LESSON" };
}

// ─── Helpers ───────────────────────────────────────────────────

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

function getNextSubtopic(
  topic: string,
  completedSubtopics: string[]
): string {
  // This is a simplified version - in production, this would query a course structure
  const commonSubtopics = [
    "basics",
    "fundamentals",
    "intermediate",
    "advanced",
    "applications",
  ];

  for (const subtopic of commonSubtopics) {
    if (!completedSubtopics.includes(subtopic)) {
      return subtopic;
    }
  }

  return "review";
}

function determineNextStepType(
  mastery: number,
  recentQuiz: unknown | null
): NextStepResult["step"]["type"] {
  if (mastery >= 0.8) {
    return "next_topic";
  } else if (mastery >= 0.6) {
    return "continue";
  } else if (mastery >= 0.4) {
    return "practice";
  } else {
    return "review";
  }
}

// ─── Handlers ──────────────────────────────────────────────────

/**
 * Get Next Step
 *
 * Analyzes user progress and recent quiz performance to determine
 * the optimal next learning step for the user.
 */
export const getNextStep = async (
  user: User
): Promise<NextStepResult> => {
  try {
    // Fetch user progress
    const progress = await prisma.userProgress.findUnique({
      where: { userId: user.id },
    });

    // New user - recommend assessment
    if (!progress) {
      return {
        success: true,
        step: {
          type: "assessment",
          message: "Welcome! Let's start with a quick assessment to personalize your learning path.",
          metadata: {
            isNewUser: true,
          },
        },
      };
    }

    // Fetch most recent quiz result
    const recentQuiz = await prisma.quizResult.findFirst({
      where: {
        userId: user.id,
        completed: true,
      },
      orderBy: {
        createdAt: "desc",
      },
    });

    // Get the topic with most recent activity
    const topicKeys = Object.keys(progress.topicProgress || {});
    const mostRecentTopic = topicKeys[topicKeys.length - 1];

    if (!mostRecentTopic) {
      return {
        success: true,
        step: {
          type: "assessment",
          message: "You're ready to start learning! Choose a topic to begin.",
          metadata: {
            hasProgress: true,
            noActiveTopic: true,
          },
        },
      };
    }

    const topicProgress = (progress.topicProgress as any)[mostRecentTopic];

    // Determine next step based on mastery and recent quiz performance
    const stepType = determineNextStepType(topicProgress.mastery, recentQuiz);

    let message = "";
    const metadata: Record<string, unknown> = {
      currentTopic: mostRecentTopic,
      mastery: topicProgress.mastery,
      completedTopics: topicProgress.completedTopics,
    };

    switch (stepType) {
      case "next_topic": {
        const nextSubtopic = getNextSubtopic(
          mostRecentTopic,
          topicProgress.completedTopics
        );
        message = `Great job! You've mastered ${mostRecentTopic}. Let's move on to ${nextSubtopic}.`;
        metadata.nextSubtopic = nextSubtopic;
        break;
      }

      case "continue":
        message = `You're making good progress in ${mostRecentTopic}. Keep going!`;
        break;

      case "practice":
        message = `Let's practice ${mostRecentTopic} a bit more to build your confidence.`;
        metadata.recommendedPractice = true;
        break;

      case "review":
        message = `Let's review ${mostRecentTopic} fundamentals to strengthen your understanding.`;
        metadata.recommendedReview = true;
        break;

      default:
        message = "Continue your learning journey!";
    }

    // Add recent quiz context if available
    if (recentQuiz) {
      metadata.recentQuiz = {
        accuracy: recentQuiz.accuracy,
        topic: recentQuiz.topic,
        completedAt: recentQuiz.createdAt,
      };
    }

    return {
      success: true,
      step: {
        type: stepType,
        topic: mostRecentTopic,
        subtopic: topicProgress.currentSubtopic,
        message,
        metadata,
      },
    };
  } catch (error) {
    console.error("[getNextStep] Error:", error);
    throw error;
  }
};

/**
 * Complete Topic
 *
 * Marks a topic/subtopic as completed and updates user progress,
 * XP, and potentially triggers level up.
 *
 * XP math is routed through the shared `xpLeveling` helpers (single source of
 * truth) and is idempotent on (source='quiz', sourceId=<fingerprint>) so a
 * retried completion or a parallel saveQuizResult call cannot double-grant.
 */
export const completeTopic = async (
  user: User,
  topicData: z.infer<typeof CompleteTopicSchema>
): Promise<CompleteTopicResult> => {
  try {
    // Validate input. Accuracy is the server's: quizScore / totalQuestions
    // (a client accuracy of 100 with a score of 0 paid the 90% tier + perfect).
    const parsed = CompleteTopicSchema.parse(topicData);
    const v = { ...parsed, accuracy: Math.round((parsed.quizScore / parsed.totalQuestions) * 10000) / 100 };
    const lesson = await verifiedCourseLesson(user, v.courseId, v.subtopic);

    // Determine next subtopic
    const nextSubtopic = getNextSubtopic(v.topic, [v.subtopic]);

    // Per-day-per-topic-subtopic idempotency key. A retried completion (same
    // payload, same calendar day) resolves to the same key and skips the grant.
    // A verified lesson pays once, ever (per user: the lookup below has the
    // user in it). An unverified completion saves progress and pays nothing.
    const dayKey = startOfDay().toISOString().slice(0, 10);
    const sourceId = lesson
      ? `topic-complete:${lesson.courseId}:${lesson.lessonKey}`
      : `topic-complete:${v.topic}:${v.subtopic}:${dayKey}`;

    const userRow = await prisma.user.findUnique({
      where: { id: user.id },
      select: { timezone: true },
    });
    const timezone = userRow?.timezone ?? null;

    const txn = await runAwardTransaction(async (tx, effects) => {
      // ── Idempotency: skip grant if this completion already paid out ──
      const existingEvent = await tx.xpEvent.findFirst({
        // userId is part of the lookup: the key itself has no user in it, so
        // without it the second learner to finish the same subtopic on a day
        // was treated as already paid.
        where: { userId: user.id, source: "quiz", sourceId },
      });
      const skipped = !!existingEvent || !lesson;

      // ── Load / create UserProgress ──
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
          topicProgress: {
            [v.topic]: {
              completedTopics: [v.subtopic],
              currentTopic: v.topic,
              currentSubtopic: nextSubtopic,
              mastery: v.accuracy / 100,
              quizResults: [`quiz-${Date.now()}`],
              timeSpent: v.timeSpent || 0,
            },
          },
        },
        update: {},
      });

      // ── Topic-progress merge (preserves pre-existing behavior) ──
      const currentTopicProgress =
        (progress.topicProgress as any)?.[v.topic] || {
          completedTopics: [],
          currentTopic: v.topic,
          currentSubtopic: v.subtopic,
          mastery: 0,
          quizResults: [],
          timeSpent: 0,
        };
      const updatedCompletedTopics = Array.from(
        new Set([...currentTopicProgress.completedTopics, v.subtopic])
      );
      const newMastery = Math.min(
        1,
        Number(currentTopicProgress.mastery || 0) + (v.accuracy / 100) * 0.2
      );

      // ── Server-authoritative XP via shared xpLeveling helpers ──
      const prevXp = toSafeNumber(progress.currentXp);
      const prevStreak = toSafeNumber(progress.currentStreak);

      const award = calculateQuizXPAward(
        {
          accuracy: v.accuracy,
          difficulty: v.difficulty ?? "medium",
          totalQuestions: v.totalQuestions,
          correctAnswers: v.quizScore,
          timeSpent: v.timeSpent ?? 0,
          currentStreak: prevStreak,
          isPerfectScore: v.accuracy >= 100,
        },
        { luckyXp: rollLuckyXp() }
      );

      // ── Day-based streak via shared streakEngine (timezone-aware) ──
      // Replaces the inline today/yesterday comparison so the streak honors the
      // user's LOCAL midnight (User.timezone), consumes Streak Freezes, and
      // records a break for paid restore.
      const streakAdvance = advanceDayStreak({
        prevStreak,
        prevMaxStreak: toSafeNumber(progress.maxStreak),
        lastActive: progress.lastActive ?? null,
        timezone,
        freezeCount: progress.streakFreezeCount ?? 0,
      });

      // ── Aggregate counters ──
      const prevTotalQuizzes = toSafeNumber(progress.totalQuizzesTaken);
      const newTotalQ =
        toSafeNumber(progress.totalQuestionsAnswered) + v.totalQuestions;
      const newTotalCorrect =
        toSafeNumber(progress.totalCorrectAnswers) + v.quizScore;
      const newAccuracy =
        newTotalQ > 0 ? (newTotalCorrect / newTotalQ) * 100 : v.accuracy;

      const progressData = {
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
        topicProgress: {
          ...((progress.topicProgress as Record<string, any> | null) || {}),
          [v.topic]: {
            completedTopics: updatedCompletedTopics,
            currentTopic: v.topic,
            currentSubtopic: nextSubtopic,
            mastery: newMastery,
            quizResults: [...currentTopicProgress.quizResults, `quiz-${Date.now()}`],
            timeSpent:
              Number(currentTopicProgress.timeSpent || 0) + (v.timeSpent || 0),
          },
        },
      };

      // ── One award function (services/xp/awardXp): multipliers, soft cap,
      //    coins and both ledger rows; the counters ride in the same update.
      //    On an idempotent skip only the counters are written. ──
      let xpAward: XpAwardResult | null = null;
      if (skipped) {
        await tx.userProgress.update({ where: { userId: user.id }, data: progressData });
      } else {
        xpAward = await awardXp(
          {
            userId: user.id,
            source: "lesson",
            sourceId,
            baseXp: award.baseTotal,
            luckyXp: award.breakdown.lucky,
            meta: { rubric: award.breakdown, topic: v.topic, subtopic: v.subtopic },
          },
          {
            tx,
          effects,
            skipIdempotencyCheck: true,
            progress,
            timezone,
            streakDays: streakAdvance.newStreak,
            extraProgressData: progressData,
          }
        );
      }
      const updatedProgress = await tx.userProgress.findUnique({ where: { userId: user.id } });
      const applied = {
        leveledUp: xpAward?.level.leveledUp ?? false,
        newLevel: xpAward?.level.after ?? toSafeNumber(progress.currentLevel),
        nextLevelThreshold: xpAward?.level.nextLevelThreshold ?? toSafeNumber(progress.nextLevelThreshold),
      };

      return { updatedProgress, award, applied, skipped, streakAdvance, xpAward };
    });

    // Non-blocking XP / level-up push (only on grant, level-up, or big haul)
    if (!txn.skipped && (txn.applied.leveledUp || (txn.xpAward?.xp ?? 0) >= 100)) {
      sendXpNotification(user.id, {
        xpEarned: txn.xpAward?.xp ?? 0,
        leveledUp: txn.applied.leveledUp,
        newLevel: txn.applied.newLevel,
      }).catch((e) =>
        console.error("[completeTopic] XP notification failed:", e)
      );
    }

    // Non-blocking streak-extended / milestone push
    if (!txn.skipped && txn.streakAdvance.extended) {
      onStreakAdvanced(user.id, txn.streakAdvance);
      sendStreakExtendedNotification(user.id, {
        newStreak: txn.streakAdvance.newStreak,
        previousStreak: txn.streakAdvance.previousStreak,
        isMilestone: txn.streakAdvance.isMilestone,
      }).catch((e) =>
        console.error("[completeTopic] streak notification failed:", e)
      );
    }

    // Fire-and-forget: record the lesson-completion learning event (a qualifying
    // streak action + engine personalization signal).
    recordEvent({
      userId: user.id,
      eventType: ActivityEventType.COURSE_LESSON_COMPLETED,
      entityId: v.topic,
      entityType: "topic",
      metadata: { subtopic: v.subtopic },
    }).catch((e) => console.warn("[completeTopic] activity event failed:", e));

    // ── Professor Jerry: aggregate LearningEvidence (fire-and-forget) ──
    void emitTopicCompletionEvidence({
      userId: user.id,
      topic: v.topic,
      subtopic: v.subtopic,
      dayKey,
      accuracy: Number(v.accuracy),
      totalQuestions: Number(v.totalQuestions),
    }).catch(() => { /* swallow */ });

    // Best-effort: auto-complete the `complete_lesson` daily task server-side
    // (anti-cheat — clients can no longer tap to complete; the task completes
    // when the topic/lesson is actually finished). Idempotent (once/day),
    // wrapped in try/catch so a task error never fails the topic completion.
    (async () => {
      try {
        await applyDailyTask(user.id, "complete_lesson");
      } catch (err) {
        console.error("[completeTopic] complete_lesson daily task failed:", err);
      }
    })();

    return {
      success: true,
      progress: txn.updatedProgress,
      xpEarned: txn.xpAward?.xp ?? 0,
      coinsGained: txn.xpAward?.coins ?? 0,
      award: txn.xpAward,
      leveledUp: txn.applied.leveledUp,
      newLevel: txn.applied.leveledUp ? txn.applied.newLevel : undefined,
      nextLevelThreshold: txn.applied.nextLevelThreshold,
      nextStep: nextSubtopic,
      // Why no XP was paid: the lesson is not one of the user's own courses.
      ...(lesson ? {} : { awardWithheld: { reason: "UNVERIFIED_LESSON" as const } }),
    };
  } catch (error) {
    console.error("[completeTopic] Error:", error);
    throw error;
  }
};

/**
 * Express handler wrapper for getNextStep
 */
export const getNextStepHandler = async (req: Request, res: Response) => {
  const user = req.user as User;
  const result = await getNextStep(user);
  res.json(result);
};

/**
 * Express handler wrapper for completeTopic
 */
export const completeTopicHandler = async (req: Request, res: Response) => {
  const user = req.user as User;
  const result = await completeTopic(user, req.body);
  res.json(result);
};
