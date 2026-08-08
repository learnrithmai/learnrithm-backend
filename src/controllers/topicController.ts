import { Request, Response } from 'express';
import prisma from '@/config/db/prisma';
import { asyncWrapper } from '@/middleware/asyncWrapper';
import {
  getCourseTopics,
  getTopic,
  completeTopic,
  getNextTopic,
  getTopicsByModule,
} from '@/services/course/topicCreationService';
import logger from '@/utils/chalkLogger';

/**
 * Compute topics from Course.content JSON (SIMPLIFIED)
 * This function parses Course.content and generates simple topic objects
 * @param courseId - Course ID
 * @param userId - Optional user ID (not used in simplified version)
 * @returns Array of computed topic objects
 */
const getComputedCourseTopics = async (courseId: string, userId?: string) => {
  const course = await prisma.course.findUnique({
    where: { id: courseId },
    select: {
      content: true,
      id: true,
      title: true,
      metadata: true
    }
  });

  if (!course) {
    throw new Error('Course not found');
  }

  // Parse Course.content JSON
  let courseContent;
  try {
    courseContent = JSON.parse(course.content);
  } catch (parseError) {
    throw new Error('Course content is malformed. Please contact support.');
  }

  if (!courseContent?.topics || !Array.isArray(courseContent.topics)) {
    throw new Error('No topics found in course content');
  }

  // Simple topic computation
  const computedTopics = [];

  for (let moduleIndex = 0; moduleIndex < courseContent.topics.length; moduleIndex++) {
    const module = courseContent.topics[moduleIndex];

    if (!module.subtopics || !Array.isArray(module.subtopics)) {
      continue;
    }

    for (let lessonIndex = 0; lessonIndex < module.subtopics.length; lessonIndex++) {
      const lesson = module.subtopics[lessonIndex];

      // Simple virtual topic ID
      const virtualTopicId = `${courseId}-${moduleIndex}-${lessonIndex}`;

      // Simple topic object
      computedTopics.push({
        id: virtualTopicId,
        courseId,
        title: lesson.title || `Module ${moduleIndex + 1}, Lesson ${lessonIndex + 1}`,
        theory: lesson.theory || '',
        youtubeVideoId: lesson.youtube || null,
        image: lesson.image || '',
        moduleIndex,
        lessonIndex,
        order: moduleIndex * 100 + lessonIndex,
        lessonCompleted: lesson.done || false,
        isComputed: true
      });
    }
  }

  if (computedTopics.length === 0) {
    throw new Error('Failed to compute any topics from course content');
  }

  return computedTopics;
};

/**
 * GET /api/v2/course/:courseId/topics
 * Get all topics for a course with progress tracking
 * Enhanced: Uses computed topics from Course.content with fallback to database topics
 */
export const getCourseTopicsHandler = asyncWrapper(async (req: Request, res: Response) => {
  const { identifier } = req.params;
  const user = req.user as { id: string; email: string };

  if (!identifier) {
    return res.status(400).json({ success: false, message: 'courseId is required' });
  }

  try {
    let topics;
    let source = 'unknown';

    // Try computed topics first
    try {
      topics = await getComputedCourseTopics(identifier, user?.id);
      source = 'computed';
      logger.info(`[Topics] Successfully loaded ${topics.length} computed topics for course ${identifier}`);
    } catch (computedError) {
      logger.warn(`[Topics] Computed topics failed, falling back to database:`, computedError);

      // Fallback to database topics
      try {
        topics = await getCourseTopics(identifier, user?.id);
        source = 'database';
        logger.info(`[Topics] Successfully loaded ${topics.length} database topics for course ${identifier}`);
      } catch (dbError) {
        logger.error(`[Topics] Both computed and database topics failed for course ${identifier}:`, dbError);

        // Return a more helpful error message
        return res.status(404).json({
          success: false,
          message: 'No topics found for this course. The course content may still be generating.',
          retryable: true,
          courseId: identifier
        });
      }
    }

    return res.json({
      success: true,
      topics,
      count: topics.length,
      source,
      courseId: identifier
    });
  } catch (error) {
    logger.error('[Topic] Error fetching course topics:', error);
    return res.status(500).json({ success: false, message: 'Failed to fetch topics' });
  }
});

/**
 * GET /api/v2/topic/:topicId
 * Get a single topic by ID
 */
export const getTopicHandler = asyncWrapper(async (req: Request, res: Response) => {
  const { topicId } = req.params;

  if (!topicId) {
    return res.status(400).json({ success: false, message: 'topicId is required' });
  }

  try {
    const topic = await getTopic(topicId);

    if (!topic) {
      return res.status(404).json({ success: false, message: 'Topic not found' });
    }

    return res.json({ success: true, topic });
  } catch (error) {
    logger.error('[Topic] Error fetching topic:', error);
    return res.status(500).json({ success: false, message: 'Failed to fetch topic' });
  }
});

/**
 * POST /api/v2/topic/:topicId/complete
 * Mark a topic/lesson as completed
 */
export const completeTopicHandler = asyncWrapper(async (req: Request, res: Response) => {
  const { topicId } = req.params;
  const user = req.user as { id: string; email: string };

  if (!topicId) {
    return res.status(400).json({ success: false, message: 'topicId is required' });
  }

  if (!user?.id) {
    return res.status(401).json({ success: false, message: 'Authentication required' });
  }

  try {
    const topic = await completeTopic(topicId, user.id);

    return res.json({
      success: true,
      topic,
      message: 'Topic marked as completed',
    });
  } catch (error: any) {
    logger.error('[Topic] Error completing topic:', error);

    if (error.message === 'Topic not found') {
      return res.status(404).json({ success: false, message: 'Topic not found' });
    }

    return res.status(500).json({ success: false, message: 'Failed to complete topic' });
  }
});

/**
 * GET /api/v2/topic/:topicId/next-step
 * Get the next topic or quiz after completing current topic
 */
export const getNextStepHandler = asyncWrapper(async (req: Request, res: Response) => {
  const { topicId } = req.params;

  if (!topicId) {
    return res.status(400).json({ success: false, message: 'topicId is required' });
  }

  try {
    const currentTopic = await getTopic(topicId);

    if (!currentTopic) {
      return res.status(404).json({ success: false, message: 'Current topic not found' });
    }

    const nextTopic = await getNextTopic(topicId);

    // Determine the next action
    if (nextTopic) {
      // There's a next topic - should take quiz first
      return res.json({
        success: true,
        action: 'quiz',
        message: `Test your knowledge of ${currentTopic.title}`,
        nextTopicId: nextTopic.id,
        targetUrl: `/quiz/topic?topicId=${topicId}`,
        quizRequired: currentTopic.quizRequired,
        quizGenerated: currentTopic.quizGenerated,
      });
    } else {
      // This is the last topic - should take final quiz
      return res.json({
        success: true,
        action: 'final_quiz',
        message: 'Take comprehensive course quiz',
        nextTopicId: null,
        targetUrl: `/quiz/comprehensive?courseId=${currentTopic.courseId}`,
      });
    }
  } catch (error) {
    logger.error('[Topic] Error getting next step:', error);
    return res.status(500).json({ success: false, message: 'Failed to get next step' });
  }
});

/**
 * GET /api/v2/course/:courseId/topics/by-module
 * Get topics grouped by module
 */
export const getTopicsByModuleHandler = asyncWrapper(async (req: Request, res: Response) => {
  const { courseId } = req.params;

  if (!courseId) {
    return res.status(400).json({ success: false, message: 'courseId is required' });
  }

  try {
    const topicsByModule = await getTopicsByModule(courseId);

    return res.json({
      success: true,
      modules: topicsByModule,
    });
  } catch (error) {
    logger.error('[Topic] Error fetching topics by module:', error);
    return res.status(500).json({ success: false, message: 'Failed to fetch topics by module' });
  }
});
