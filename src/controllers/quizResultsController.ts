/**
 * Quiz Results Controller
 *
 * Handles differentiated quiz results by type:
 *  GET /api/v2/user/course/:courseId/quiz-results — get quiz results for a course, grouped by type
 */

import { Request, Response } from "express";
import prisma from "@/config/db/prisma";

/**
 * GET /api/v2/user/course/:courseId/quiz-results
 *
 * Get quiz results for a specific course, differentiated by quizType.
 * Groups results by type (pre-assessment, post-assessment, practice, etc.)
 *
 * NOTE: This implementation fetches the course first to get its mainTopic,
 * then filters quiz results by that topic since QuizResult doesn't have a direct courseId field.
 * This is a workaround until courseId is added to the QuizResult schema.
 */
export const getQuizResults = async (
  req: Request,
  res: Response
): Promise<void> => {
  const user = (req.user as { id?: string; email?: string } | undefined);
  const { courseId } = req.params;

  // Validation
  if (!user?.id) {
    res.status(401).json({
      success: false,
      error: "User not authenticated",
    });
    return;
  }

  if (!courseId) {
    res.status(400).json({
      success: false,
      error: "Course ID is required",
    });
    return;
  }

  try {
    // First, get the course to find its mainTopic
    const course = await prisma.course.findUnique({
      where: { id: courseId },
      select: { mainTopic: true, title: true },
    });

    if (!course) {
      res.status(404).json({
        success: false,
        error: "Course not found",
      });
      return;
    }

    // Fetch quiz results for the user filtered by the course's mainTopic
    // This associates quizzes with courses through the topic field
    const quizResults = await prisma.quizResult.findMany({
      where: {
        userId: user.id,
        topic: course.mainTopic, // Filter by course topic
      },
      orderBy: { createdAt: "desc" },
    });

    // Group results by quizType
    const differentiatedResults: Record<string, typeof quizResults> = {};

    for (const result of quizResults) {
      const quizType = result.quizType || "general"; // Default to "general" if no type

      if (!differentiatedResults[quizType]) {
        differentiatedResults[quizType] = [];
      }

      differentiatedResults[quizType].push(result);
    }

    res.json({
      success: true,
      courseId,
      courseTitle: course.title,
      courseTopic: course.mainTopic,
      results: differentiatedResults,
    });
  } catch (error) {
    console.error("Error fetching quiz results:", error);
    res.status(500).json({
      success: false,
      error: "Failed to fetch quiz results",
    });
  }
};
