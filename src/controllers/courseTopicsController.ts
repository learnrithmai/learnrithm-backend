import { Request, Response } from "express";
import { stripStrayMetadataKeys } from './course-controller';
import prisma from "@/config/db/prisma";
import logger from "@/utils/chalkLogger";
import { createTopicsForCourse, safeCreateTopics } from "@/services/course/topicCreationService";

/**
 * GET /api/v2/course/:identifier/topics
 *
 * Retrieves all topics for a course in order with user progress.
 * The identifier can be either a course ID or courseIdentifier.
 *
 * @param req - Express request with params.identifier (course ID or courseIdentifier)
 * @param res - Express response
 *
 * Returns:
 * - success: true
 * - topics: Array of course topics with user progress
 *   Each topic includes:
 *   - id, title, mainTopic, subtopic
 *   - topicOrder (ordering within the course)
 *   - progress, completed (course-level progress)
 *   - contentType, difficulty
 *   - createdAt, updatedAt
 *   - userProgress (null or object with completion data)
 */
export const getCourseTopics = async (req: Request, res: Response) => {
  try {
    const user = req.user as { id: string; email: string };
    const { identifier } = req.params;

    if (!identifier) {
      return res.status(400).json({
        success: false,
        message: "Course identifier is required",
      });
    }

    // First, verify the user owns this course and get full course details
    const course = await prisma.course.findFirst({
      where: {
        OR: [
          { id: identifier },
          { courseIdentifier: identifier },
        ],
        userEmail: user.email,
      },
      select: {
        id: true,
        content: true,
        metadata: true,
      },
    });

    if (!course) {
      return res.status(404).json({
        success: false,
        message: "Course not found",
      });
    }

    // Fetch all topics for this course using the Topic table
    const topics = await prisma.topic.findMany({
      where: {
        courseId: course.id,
      },
      orderBy: [
        { order: 'asc' },
        { moduleIndex: 'asc' },
        { lessonIndex: 'asc' },
      ],
      select: {
        id: true,
        courseId: true,
        title: true,
        moduleIndex: true,
        lessonIndex: true,
        theory: true,
        youtubeVideoId: true,
        image: true,
        order: true,
        quizGenerated: true,
        quizRequired: true,
        quizScore: true,
        quizStatus: true,
        lessonCompleted: true,
        completedAt: true,
        createdAt: true,
        updatedAt: true,
      } as any,
    });

    // Check if any topics were found
    if (!topics || topics.length === 0) {
      logger.info(`[CourseTopics] No topics found for course ${course.id} (${identifier})`);

      // Regenerate topics from content whenever they're missing — not just
      // when a creation-time failure flag was set. The flag was never written
      // for the common case (content in a shape the extractor didn't
      // recognize → 0 topics → warn only), so most existing courses 404'd
      // here forever. With the shape-agnostic extractor this now heals any
      // legacy course on first open.
      if (course.content) {
        logger.info(`[CourseTopics] Attempting to regenerate topics for course ${course.id} from content`);

        try {
          const result = await createTopicsForCourse(course.id, course.content);

          logger.info(`[CourseTopics] Successfully regenerated ${result.count} topics for course ${course.id}`);

          // Clear the error flag
          await prisma.course.update({
            where: { id: course.id },
            data: {
              metadata: {
                ...stripStrayMetadataKeys(course.metadata as Record<string, unknown>),
                topicsGenerationFailed: false,
                topicsGenerationError: null,
                topicsRegeneratedAt: new Date().toISOString(),
              } as any
            }
          });

          // Return the newly created topics with progress info
          const topicsWithProgress = result.topics.map((topic) => {
            return {
              ...topic,
              userProgress: {
                isCurrentTopic: false, // Will be updated when user starts a topic
                isLastCompleted: false,
                quizPending: false,
                quizRequired: true,
              },
            };
          });

          return res.json({
            success: true,
            topics: topicsWithProgress,
            message: "Topics were regenerated successfully",
          });
        } catch (regenError) {
          logger.error(`[CourseTopics] Failed to regenerate topics for course ${course.id}:`, regenError);

          return res.status(404).json({
            success: false,
            message: "No topics found for this course",
            retryable: true,
            error: "Course topics are still being generated. Please try again in a few moments.",
          });
        }
      }

      return res.status(404).json({
        success: false,
        message: "No topics found for this course",
        retryable: true,
        error: "Course topics are still being generated. Please try again in a few moments.",
      });
    }

    // Fetch course-level progress for this user
    const courseProgress = await prisma.topicProgress.findFirst({
      where: {
        courseIdentifier: identifier,
        userEmail: user.email,
      },
      select: {
        currentTopic: true,
        lastCompletedTopic: true,
        quizPending: true,
        quizRequired: true,
      },
    });

    // Attach user progress to each topic based on course-level progress
    const topicsWithProgress = topics.map((topic) => {
      // Determine if this is the current topic
      const isCurrentTopic = courseProgress?.currentTopic === topic.id;
      // Determine if this was the last completed topic
      const isLastCompleted = courseProgress?.lastCompletedTopic === topic.id;

      return {
        ...topic,
        userProgress: {
          isCurrentTopic,
          isLastCompleted,
          quizPending: courseProgress?.quizPending || false,
          quizRequired: courseProgress?.quizRequired || true,
        },
      };
    });

    return res.json({
      success: true,
      topics: topicsWithProgress,
    });
  } catch (error) {
    logger.error("Error retrieving course topics:", error as string);
    return res.status(500).json({
      success: false,
      message: "Failed to retrieve course topics",
      error: error instanceof Error ? error.message : String(error),
    });
  }
};

/**
 * POST /api/v2/course/:id/topics/create-background
 *
 * Creates Topic records in the background for a course that already exists.
 * This is a non-blocking operation - course creation succeeds regardless of Topic creation.
 *
 * @param req - Express request with params.id (course ID)
 * @param res - Express response
 *
 * Returns:
 * - success: true/false
 * - total: Total number of topics to create
 * - created: Number of topics successfully created
 * - failed: Number of topics that failed to create
 * - partial: true if some topics failed
 * - message: Status message
 */
export const createTopicsInBackground = async (req: Request, res: Response) => {
  try {
    const user = req.user as { id: string; email: string };
    const { id: courseId } = req.params;

    if (!courseId) {
      return res.status(400).json({
        success: false,
        message: "Course ID is required",
      });
    }

    logger.info(`[BackgroundTopics] Starting background topic creation for course ${courseId}`);

    // Verify the user owns this course
    const course = await prisma.course.findFirst({
      where: {
        id: courseId,
        userEmail: user.email,
      },
      select: {
        id: true,
        content: true,
        metadata: true,
      },
    });

    if (!course) {
      return res.status(404).json({
        success: false,
        message: "Course not found",
      });
    }

    if (!course.content) {
      return res.status(400).json({
        success: false,
        message: "Course has no content to generate topics from",
      });
    }

    // Use safe topic creation that doesn't fail course creation
    const result = await safeCreateTopics(course.id, course.content);

    logger.info(`[BackgroundTopics] Completed for course ${courseId}: ${result.created}/${result.total} created, ${result.failed} failed`);

    // Update course metadata with topic creation results
    await prisma.course.update({
      where: { id: course.id },
      data: {
        metadata: {
          ...stripStrayMetadataKeys(course.metadata as Record<string, unknown>),
          topicsCreated: result.created,
          topicsTotal: result.total,
          topicsFailed: result.failed,
          topicsCreationSuccess: result.success,
          topicsCreatedAt: new Date().toISOString(),
          lastTopicCreationError: result.failed > 0 ? result.errors.join('; ') : null,
        } as any
      }
    });

    // Return appropriate response based on results
    if (result.success) {
      return res.json({
        success: true,
        total: result.total,
        created: result.created,
        failed: result.failed,
        partial: false,
        message: `Successfully created ${result.created} topics for this course`,
        topics: result.topics
      });
    } else if (result.created > 0) {
      return res.json({
        success: true,
        total: result.total,
        created: result.created,
        failed: result.failed,
        partial: true,
        message: `Partially created topics: ${result.created}/${result.total} successful. Navigation still works.`,
        topics: result.topics,
        errors: result.errors.slice(0, 5) // Return first 5 errors
      });
    } else {
      return res.status(500).json({
        success: false,
        total: result.total,
        created: result.created,
        failed: result.failed,
        partial: false,
        message: "Failed to create topics, but course navigation still works using computed topics",
        errors: result.errors.slice(0, 5)
      });
    }

  } catch (error) {
    logger.error("[BackgroundTopics] Error creating topics in background:", error as string);
    return res.status(500).json({
      success: false,
      message: "Failed to create topics in background",
      error: error instanceof Error ? error.message : String(error),
      note: "Course navigation still works using computed topics from Course.content"
    });
  }
};
