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
import jobManager from "@/services/jobs/jobManager";
import { runCourseGeneration } from "@/services/course/courseGenerationService";
import logger from "@/utils/chalkLogger";
import { notifyQuizGenerated } from "@/services/oneSignalService";

// ─── Validation Schemas ────────────────────────────────────────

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
      failedConcepts.push({
        id: q.id || idx,
        question: q.question,
        correctAnswer: q.correctAnswer,
        userAnswer: q.userAnswer ?? q.selectedAnswer,
        explanation: q.explanation,
      });
    }
  });

  return { failedQuestionIds, failedConcepts };
}

// In-memory deduplication for double-save prevention
const recentSaves = new Map<string, number>();
const DEDUP_WINDOW_MS = 10_000;

setInterval(() => {
  const cutoff = Date.now() - DEDUP_WINDOW_MS * 6;
  for (const [key, ts] of recentSaves) {
    if (ts < cutoff) recentSaves.delete(key);
  }
}, 60_000);

// ─── Handlers ──────────────────────────────────────────────────

/**
 * POST /quiz/save-result
 *
 * Save a solo quiz result with optional analysis. Includes:
 * - Deduplication (same user + topic + score within 10s window)
 * - QuizResult creation with linked QuizAnalysis (transaction)
 * - Fire-and-forget personalized course generation for failed concepts
 */
export const saveQuizResult = async (
  req: Request,
  res: Response
): Promise<void> => {
  const user = getUser(req);
  const body = SaveQuizResultSchema.parse(req.body);

  const accuracy =
    body.totalQuestions > 0
      ? Math.round((body.score / body.totalQuestions) * 10000) / 100
      : 0;

  // Dedup check
  const dedupKey = `save_${user.id}_${body.topic}_${body.score}_${body.totalQuestions}`;
  const now = Date.now();
  const lastSave = recentSaves.get(dedupKey);
  if (typeof lastSave === "number" && now - lastSave < DEDUP_WINDOW_MS) {
    res.status(409).json({ error: "Result already saved recently" });
    return;
  }

  const { failedQuestionIds, failedConcepts } = identifyFailedQuestions(
    body.questions as Record<string, unknown>[]
  );

  // Create QuizResult + optional QuizAnalysis in a transaction
  const quizResult = await prisma.$transaction(async (tx) => {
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
          recommendedResources: body.analysis.recommendedResources ?? {},
          modelUsed: body.analysis.modelUsed ?? null,
        } as any,
      });
    }

    return result;
  });

  recentSaves.set(dedupKey, now);

  // Fire-and-forget: send quiz completion notification
  notifyQuizGenerated(user.id, quizResult.id, body.topic).catch((error) => {
    logger.warn('[QuizResult] Failed to send quiz notification:', error);
  });

  // Fire-and-forget: generate personalized course from failed concepts
  if (failedConcepts.length >= 2) {
    triggerCourseGeneration(user, body.topic, failedConcepts, quizResult.id).catch(
      (err) =>
        logger.warn(
          "QuizResult",
          `Background course gen failed for ${quizResult.id}: ${err}`
        )
    );
  }

  res.json({
    success: true,
    message: "Saved",
    quizResult: {
      id: quizResult.id,
      score: body.score,
      total: body.totalQuestions,
      accuracy,
    },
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
  const jobId = jobManager.createJob(user.id, "personalized-course");

  runCourseGeneration(jobId, user.id, {
    course: body.topic,
    subtopic,
    educationLevel: body.educationLevel,
  })
    .then(async () => {
      // Get the generated course from the job result
      const job = jobManager.getJob(jobId);
      const courseData = job?.result as { courseId?: string } | undefined;

      await prisma.quizCourseRecommendation.update({
        where: { id: recommendation.id },
        data: {
          status: "completed",
          courseId: courseData?.courseId || null,
          generationCompleted: new Date(),
        },
      });
    })
    .catch(async (err) => {
      logger.error(
        "PersonalizedCourse",
        `Generation failed for ${recommendation.id}: ${err}`
      );
      await prisma.quizCourseRecommendation
        .update({
          where: { id: recommendation.id },
          data: {
            status: "failed",
            errorMessage: String(err).slice(0, 500),
          },
        })
        .catch(() => { });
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

  // Fire-and-forget
  const jobId = jobManager.createJob(user.id, "progressive-course");

  runCourseGeneration(jobId, user.id, {
    course: body.topic,
    subtopic,
    educationLevel: body.educationLevel,
  })
    .then(async () => {
      const job = jobManager.getJob(jobId);
      const courseData = job?.result as { courseId?: string } | undefined;

      await prisma.quizCourseRecommendation.update({
        where: { id: recommendation.id },
        data: {
          status: "completed",
          courseId: courseData?.courseId || null,
          generationCompleted: new Date(),
        },
      });
    })
    .catch(async (err) => {
      logger.error(
        "ProgressiveCourse",
        `Generation failed for ${recommendation.id}: ${err}`
      );
      await prisma.quizCourseRecommendation
        .update({
          where: { id: recommendation.id },
          data: {
            status: "failed",
            errorMessage: String(err).slice(0, 500),
          },
        })
        .catch(() => { });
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
  const jobId = jobManager.createJob(user.id, "auto-personalized-course");

  runCourseGeneration(jobId, user.id, {
    course: topic,
    subtopic,
    educationLevel: "intermediate",
  })
    .then(async () => {
      const job = jobManager.getJob(jobId);
      const courseData = job?.result as { courseId?: string } | undefined;

      await prisma.quizCourseRecommendation.update({
        where: { id: recommendation.id },
        data: {
          status: "completed",
          courseId: courseData?.courseId || null,
          generationCompleted: new Date(),
        },
      });
    })
    .catch(async (err) => {
      logger.error(
        "AutoCourseGen",
        `Auto-gen failed for result ${quizResultId}: ${err}`
      );
      await prisma.quizCourseRecommendation
        .update({
          where: { id: recommendation.id },
          data: {
            status: "failed",
            errorMessage: String(err).slice(0, 500),
          },
        })
        .catch(() => { });
    });
}
