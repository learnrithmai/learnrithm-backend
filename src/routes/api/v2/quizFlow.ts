/**
 * Quiz Flow Routes
 *
 * Adaptive learning flow endpoints:
 *  GET  /quiz-flow/next-step    — Get recommended next learning step
 *  POST /quiz-flow/complete     — Mark topic as completed and update progress
 */

import { Router } from "express";
import { asyncWrapper } from "@/middleware/asyncWrapper";
import frontendSessionAuth from "@/middleware/auth/frontendSessionAuth";
import {
  getNextStepHandler,
  completeTopicHandler,
} from "@/controllers/quizFlowController";

const router = Router();

// ─── Protected routes (require auth) ───────────────────────────

/**
 * GET /api/v2/quiz-flow/next-step
 *
 * Returns the recommended next learning step based on user progress
 * and recent quiz performance.
 *
 * Response:
 * {
 *   success: true,
 *   step: {
 *     type: "assessment" | "continue" | "review" | "practice" | "next_topic" | "level_up",
 *     topic?: string,
 *     subtopic?: string,
 *     message: string,
 *     metadata?: Record<string, unknown>
 *   }
 * }
 */
router.get(
  "/next-step",
  frontendSessionAuth,
  asyncWrapper(getNextStepHandler)
);

/**
 * POST /api/v2/quiz-flow/complete
 *
 * Marks a topic/subtopic as completed and updates user progress,
 * XP, and potentially triggers level up.
 *
 * Request body:
 * {
 *   topic: string,
 *   subtopic: string,
 *   quizScore: number,
 *   totalQuestions: number,
 *   accuracy: number,
 *   timeSpent?: number,
 *   difficulty?: "easy" | "medium" | "hard"
 * }
 *
 * Response:
 * {
 *   success: true,
 *   progress: UserProgress,
 *   xpEarned: number,
 *   leveledUp?: boolean,
 *   newLevel?: number,
 *   nextStep?: string
 * }
 */
router.post(
  "/complete",
  frontendSessionAuth,
  asyncWrapper(completeTopicHandler)
);

export default router;
