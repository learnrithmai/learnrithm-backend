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

// ─── Validation Schemas ────────────────────────────────────────

const CompleteTopicSchema = z.object({
  topic: z.string().min(1, "Topic is required"),
  subtopic: z.string().min(1, "Subtopic is required"),
  quizScore: z.number().int().min(0).max(100),
  totalQuestions: z.number().int().min(1),
  accuracy: z.number().min(0).max(100),
  timeSpent: z.number().int().min(0).optional(),
  difficulty: z.enum(["easy", "medium", "hard"]).optional(),
});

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
  leveledUp?: boolean;
  newLevel?: number;
  nextStep?: string;
}

// ─── Helpers ───────────────────────────────────────────────────

function calculateXP(
  accuracy: number,
  difficulty: string = "medium",
  timeSpent: number = 0
): number {
  let baseXP = Math.round((accuracy / 100) * 50);

  // Difficulty multiplier
  const difficultyMultiplier: Record<string, number> = {
    easy: 1,
    medium: 1.5,
    hard: 2,
  };
  baseXP = Math.round(baseXP * (difficultyMultiplier[difficulty] || 1.5));

  // Time efficiency bonus (completing quickly gives bonus)
  if (timeSpent > 0 && timeSpent < 1800) {
    // Less than 30 minutes
    const efficiencyBonus = Math.round(baseXP * 0.2);
    baseXP += efficiencyBonus;
  }

  // Perfect score bonus
  if (accuracy === 100) {
    baseXP += 25;
  }

  return Math.max(0, baseXP);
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
 */
export const completeTopic = async (
  user: User,
  topicData: z.infer<typeof CompleteTopicSchema>
): Promise<CompleteTopicResult> => {
  try {
    // Validate input
    const validatedData = CompleteTopicSchema.parse(topicData);

    // Fetch existing progress
    const existingProgress = await prisma.userProgress.findUnique({
      where: { userId: user.id },
    });

    // Calculate XP reward
    const xpEarned = calculateXP(
      validatedData.accuracy,
      validatedData.difficulty,
      validatedData.timeSpent
    );

    // Determine next subtopic
    const nextSubtopic = getNextSubtopic(validatedData.topic, [
      validatedData.subtopic,
    ]);

    if (existingProgress) {
      // Update existing progress
      const currentTopicProgress =
        (existingProgress.topicProgress as any)?.[validatedData.topic] || {
          completedTopics: [],
          currentTopic: validatedData.topic,
          currentSubtopic: validatedData.subtopic,
          mastery: 0,
          quizResults: [],
          timeSpent: 0,
        };

      // Update topic progress
      const updatedCompletedTopics = Array.from(
        new Set([...currentTopicProgress.completedTopics, validatedData.subtopic])
      );

      const newMastery = Math.min(
        1,
        currentTopicProgress.mastery + validatedData.accuracy / 100 * 0.2
      );

      const newTotalQuestionsAnswered =
        Number(existingProgress.totalQuestionsAnswered || 0) + validatedData.totalQuestions;
      const newTotalCorrect =
        Number(existingProgress.totalCorrectAnswers || 0) + validatedData.quizScore;
      const newOverallAccuracy =
        newTotalQuestionsAnswered > 0
          ? (newTotalCorrect / newTotalQuestionsAnswered) * 100
          : validatedData.accuracy;

      const newXp = Number(existingProgress.currentXp || 0) + xpEarned;
      const currentLevel = existingProgress.currentLevel || 1;
      const currentThreshold = existingProgress.nextLevelThreshold || 100;

      let leveledUp = false;
      let newLevel = currentLevel;
      let newThreshold = currentThreshold;

      // Check for level up
      if (newXp >= currentThreshold) {
        leveledUp = true;
        newLevel = Number(currentLevel) + 1;
        newThreshold = Math.round(Number(currentThreshold) * 1.5);
      }

      const updatedProgress = await prisma.userProgress.update({
        where: { userId: user.id },
        data: {
          currentXp: newXp,
          currentLevel: newLevel,
          nextLevelThreshold: newThreshold,
          topicProgress: {
            ...(existingProgress.topicProgress || {}),
            [validatedData.topic]: {
              completedTopics: updatedCompletedTopics,
              currentTopic: validatedData.topic,
              currentSubtopic: nextSubtopic,
              mastery: newMastery,
              quizResults: [...currentTopicProgress.quizResults, `quiz-${Date.now()}`],
              timeSpent:
                Number(currentTopicProgress.timeSpent || 0) + (validatedData.timeSpent || 0),
            },
          },
          totalQuestionsAnswered: newTotalQuestionsAnswered,
          totalCorrectAnswers: newTotalCorrect,
          overallAccuracy: newOverallAccuracy,
          lastActive: new Date(),
        },
      });

      return {
        success: true,
        progress: updatedProgress,
        xpEarned,
        leveledUp,
        newLevel: leveledUp ? Number(newLevel) : undefined,
        nextStep: nextSubtopic,
      };
    } else {
      // Create new progress
      const newXp = xpEarned;
      const newLevel = newXp >= 100 ? 2 : 1;
      const newThreshold = newLevel >= 2 ? 150 : 100;

      const newProgress = await prisma.userProgress.upsert({
        where: { userId: user.id },
        create: {
          userId: user.id,
          userEmail: user.email,
          currentXp: newXp,
          currentLevel: newLevel,
          nextLevelThreshold: newThreshold,
          topicProgress: {
            [validatedData.topic]: {
              completedTopics: [validatedData.subtopic],
              currentTopic: validatedData.topic,
              currentSubtopic: nextSubtopic,
              mastery: validatedData.accuracy / 100,
              quizResults: [`quiz-${Date.now()}`],
              timeSpent: validatedData.timeSpent || 0,
            },
          },
          totalQuestionsAnswered: validatedData.totalQuestions,
          totalCorrectAnswers: validatedData.quizScore,
          overallAccuracy: validatedData.accuracy,
          lastActive: new Date(),
          coins: BigInt(0),
          currentStreak: BigInt(0),
          maxStreak: BigInt(0),
          totalStudyTime: BigInt(validatedData.timeSpent || 0),
          totalQuizzesTaken: BigInt(1),
          badges: [],
        },
        update: {
          currentXp: newXp,
          currentLevel: newLevel,
          nextLevelThreshold: newThreshold,
          lastActive: new Date(),
        },
      });

      return {
        success: true,
        progress: newProgress,
        xpEarned,
        leveledUp: newLevel > 1,
        newLevel: newLevel > 1 ? newLevel : undefined,
        nextStep: nextSubtopic,
      };
    }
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
