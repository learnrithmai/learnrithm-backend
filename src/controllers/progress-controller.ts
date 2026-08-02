/**
 * Progress Controller
 *
 * Provides user progress statistics:
 * - Total courses generated
 * - Total quizzes taken
 * - Average quiz score
 */

import { Request, Response } from "express";
import prisma from "@/config/db/prisma";
import { asyncWrapper } from "@/middleware/asyncWrapper";

/**
 * Get user progress statistics
 */
export const getUserProgress = asyncWrapper(
  async (req: Request, res: Response): Promise<void> => {
    try {
      // Get user from middleware
      const user = req.user as { id?: string; email?: string } | undefined;
      if (!user?.id) {
        res.status(401).json({ error: "User not authenticated" });
        return;
      }

      // Get quiz results
      const quizResults = await prisma.quizResult.findMany({
        where: { userId: user.id },
        orderBy: { createdAt: "desc" },
      });

      // Calculate quiz statistics
      const totalQuizzes = quizResults.length;
      const averageScore = totalQuizzes > 0
        ? Math.round(quizResults.reduce((sum, result) => sum + Number(result.score), 0) / totalQuizzes)
        : 0;

      // Get courses generated - use userEmail instead of userId (userId is Json? type)
      const coursesGenerated = await prisma.course.count({
        where: { userEmail: user.email },
      });

      res.status(200).json({
        success: true,
        progress: {
          coursesGenerated,
          quizzesGenerated: totalQuizzes,
          averageScore,
        },
      });
    } catch (error) {
      console.error("Error getting user progress:", error);
      res.status(500).json({
        error: "Failed to get user progress",
        details: error instanceof Error ? error.message : error,
      });
    }
  },
);