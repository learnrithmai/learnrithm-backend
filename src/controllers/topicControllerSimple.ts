import { Request, Response } from 'express';
import prisma from '@/config/db/prisma';
import { asyncWrapper } from '@/middleware/asyncWrapper';
import logger from '@/utils/chalkLogger';

/**
 * DEAD SIMPLE TOPIC CONTROLLER
 * - Uses ONLY Course model
 * - Computes topics from Course.content JSON
 * - NO separate Topic table
 */

/**
 * Course content comes in three shapes:
 *  - legacy:  { sections: [{ title, subtopics: [...] }] }
 *  - adaptive: { <mainTopic>: [{ title, subtopics: [...] }] } (keyed array)
 *  - bare array: [{ title, subtopics: [...] }] (web app save shape)
 * Normalize to the legacy sections shape so every handler works with all.
 */
const normalizeContentSections = (courseContent: any): any[] => {
  if (!courseContent || typeof courseContent !== 'object') return [];
  if (Array.isArray(courseContent.sections)) return courseContent.sections;
  // bare array of modules (web save shape)
  if (Array.isArray(courseContent)) {
    return courseContent.length > 0 && courseContent[0]?.subtopics
      ? courseContent
      : [];
  }
  // adaptive shape: first array-of-modules value in the object
  for (const value of Object.values(courseContent)) {
    if (Array.isArray(value) && value.length > 0 && value[0]?.subtopics) return value;
  }
  return [];
};

/**
 * Parse course content and generate topics array
 */
const computeTopicsFromContent = (courseId: string, courseContent: any) => {
  const sections = normalizeContentSections(courseContent);

  const topics: any[] = [];

  sections.forEach((module: any, moduleIndex: number) => {
    if (!module.subtopics || !Array.isArray(module.subtopics)) {
      return;
    }

    module.subtopics.forEach((lesson: any, lessonIndex: number) => {
      topics.push({
        id: `lesson-${moduleIndex}-${lessonIndex}`,
        courseId,
        title: lesson.title || `Module ${moduleIndex + 1}, Lesson ${lessonIndex + 1}`,
        theory: lesson.theory || '',
        youtubeVideoId: lesson.youtube || null,
        image: lesson.image || '',
        moduleIndex,
        lessonIndex,
        order: moduleIndex * 100 + lessonIndex,
        lessonCompleted: lesson.done || false,
        quizGenerated: lesson.quizGenerated || false,
        quizRequired: lesson.quizRequired !== false,
      });
    });
  });

  return topics;
};

/**
 * GET /api/v2/course/:identifier/topics
 * Get all topics for a course (computed from Course.content)
 */
export const getCourseTopicsHandler = asyncWrapper(async (req: Request, res: Response) => {
  const { identifier } = req.params;

  if (!identifier) {
    return res.status(400).json({ success: false, message: 'Course ID required' });
  }

  try {
    // Fetch course
    const course = await prisma.course.findUnique({
      where: { id: identifier },
      select: { id: true, title: true, content: true }
    });

    if (!course) {
      return res.status(404).json({ success: false, message: 'Course not found' });
    }

    // Parse content
    let courseContent;
    try {
      courseContent = JSON.parse(course.content);
    } catch {
      return res.status(400).json({ success: false, message: 'Invalid course content' });
    }

    // Compute topics
    const topics = computeTopicsFromContent(course.id, courseContent);

    return res.json({
      success: true,
      topics,
      count: topics.length,
      courseTitle: course.title
    });
  } catch (error: any) {
    logger.error('[Topics] Error:', error.message);
    return res.status(500).json({ success: false, message: 'Failed to load topics' });
  }
});

/**
 * GET /api/v2/topic/:topicId
 * Get single topic by ID (computed from course content)
 */
export const getTopicHandler = asyncWrapper(async (req: Request, res: Response) => {
  const { topicId } = req.params;
  const { courseId } = req.query;

  if (!topicId) {
    return res.status(400).json({ success: false, message: 'Topic ID required' });
  }

  if (!courseId) {
    return res.status(400).json({ success: false, message: 'Course ID required' });
  }

  try {
    // Parse topicId format: lesson-moduleIndex-lessonIndex
    const parts = topicId.split('-');
    if (parts.length !== 3 || parts[0] !== 'lesson') {
      return res.status(400).json({ success: false, message: 'Invalid topic ID format' });
    }

    const moduleStr = parts[1];
    const lessonStr = parts[2];
    const moduleIndex = parseInt(moduleStr, 10);
    const lessonIndex = parseInt(lessonStr, 10);

    if (isNaN(moduleIndex) || isNaN(lessonIndex)) {
      return res.status(400).json({ success: false, message: 'Invalid topic ID format' });
    }

    // Fetch course
    const course = await prisma.course.findUnique({
      where: { id: courseId as string },
      select: { content: true }
    });

    if (!course) {
      return res.status(404).json({ success: false, message: 'Course not found' });
    }

    // Parse content
    let courseContent;
    try {
      courseContent = JSON.parse(course.content);
    } catch {
      return res.status(400).json({ success: false, message: 'Invalid course content' });
    }

    // Get specific topic (supports both content shapes)
    const sections = normalizeContentSections(courseContent);
    if (!sections[moduleIndex]?.subtopics?.[lessonIndex]) {
      return res.status(404).json({ success: false, message: 'Topic not found' });
    }

    const lesson = sections[moduleIndex].subtopics[lessonIndex];

    const topic = {
      id: `lesson-${moduleIndex}-${lessonIndex}`,
      courseId,
      title: lesson.title || `Module ${moduleIndex + 1}, Lesson ${lessonIndex + 1}`,
      theory: lesson.theory || '',
      youtubeVideoId: lesson.youtube || null,
      image: lesson.image || '',
      moduleIndex,
      lessonIndex,
      order: moduleIndex * 100 + lessonIndex,
      lessonCompleted: lesson.done || false,
      quizGenerated: lesson.quizGenerated || false,
      quizRequired: lesson.quizRequired !== false,
    };

    return res.json({ success: true, topic });
  } catch (error: any) {
    logger.error('[Topic] Error:', error.message);
    return res.status(500).json({ success: false, message: 'Failed to fetch topic' });
  }
});

/**
 * POST /api/v2/topic/:topicId/complete
 * Mark topic as completed (updates Course.content directly)
 */
export const completeTopicHandler = asyncWrapper(async (req: Request, res: Response) => {
  const { topicId } = req.params;
  const { courseId } = req.body;
  const user = req.user as { id: string; email: string };

  if (!topicId) {
    return res.status(400).json({ success: false, message: 'Topic ID required' });
  }

  if (!courseId) {
    return res.status(400).json({ success: false, message: 'Course ID required' });
  }

  if (!user?.id) {
    return res.status(401).json({ success: false, message: 'Authentication required' });
  }

  try {
    // Parse topicId format: lesson-moduleIndex-lessonIndex
    const parts = topicId.split('-');
    if (parts.length !== 3 || parts[0] !== 'lesson') {
      return res.status(400).json({ success: false, message: 'Invalid topic ID format' });
    }

    const moduleStr = parts[1];
    const lessonStr = parts[2];
    const moduleIndex = parseInt(moduleStr, 10);
    const lessonIndex = parseInt(lessonStr, 10);

    // Fetch course
    const course = await prisma.course.findUnique({
      where: { id: courseId },
      select: { id: true, content: true, userId: true }
    });

    if (!course) {
      return res.status(404).json({ success: false, message: 'Course not found' });
    }

    // Parse content
    let courseContent;
    try {
      courseContent = JSON.parse(course.content);
    } catch {
      return res.status(400).json({ success: false, message: 'Invalid course content' });
    }

    // Mark lesson as completed (supports both content shapes)
    const sections = normalizeContentSections(courseContent);
    if (!sections[moduleIndex]?.subtopics?.[lessonIndex]) {
      return res.status(404).json({ success: false, message: 'Topic not found' });
    }

    sections[moduleIndex].subtopics[lessonIndex].done = true;

    // Update course content
    await prisma.course.update({
      where: { id: courseId },
      data: { content: JSON.stringify(courseContent) }
    });

    return res.json({
      success: true,
      message: 'Topic marked as completed'
    });
  } catch (error: any) {
    logger.error('[Topic] Error completing:', error.message);
    return res.status(500).json({ success: false, message: 'Failed to complete topic' });
  }
});

/**
 * GET /api/v2/topic/:topicId/next-step
 * Get next topic after current one and determine if quiz is needed
 */
export const getNextTopicHandler = asyncWrapper(async (req: Request, res: Response) => {
  const { topicId } = req.params;
  const { courseId } = req.query;

  if (!topicId) {
    return res.status(400).json({ success: false, message: 'Topic ID required' });
  }

  if (!courseId) {
    return res.status(400).json({ success: false, message: 'Course ID required' });
  }

  try {
    // Parse topicId format: lesson-moduleIndex-lessonIndex
    const parts = topicId.split('-');
    if (parts.length !== 3 || parts[0] !== 'lesson') {
      return res.status(400).json({ success: false, message: 'Invalid topic ID format' });
    }

    const moduleStr = parts[1];
    const lessonStr = parts[2];
    const moduleIndex = parseInt(moduleStr, 10);
    const lessonIndex = parseInt(lessonStr, 10);

    // Fetch course
    const course = await prisma.course.findUnique({
      where: { id: courseId as string },
      select: { content: true, title: true }
    });

    if (!course) {
      return res.status(404).json({ success: false, message: 'Course not found' });
    }

    // Parse content
    let courseContent;
    try {
      courseContent = JSON.parse(course.content);
    } catch {
      return res.status(400).json({ success: false, message: 'Invalid course content' });
    }

    // Find next lesson (supports both content shapes)
    const sections = normalizeContentSections(courseContent);
    let nextModuleIndex = moduleIndex;
    let nextLessonIndex = lessonIndex + 1;

    // Check if need to move to next module
    if (!sections[nextModuleIndex]?.subtopics?.[nextLessonIndex]) {
      nextModuleIndex = moduleIndex + 1;
      nextLessonIndex = 0;
    }

    // The quiz on "Next" checks understanding of the lesson JUST COMPLETED
    // (moduleIndex/lessonIndex), not the upcoming one — quizzing a learner on
    // content they haven't studied yet was the old (wrong) behaviour.
    const currentLesson = sections[moduleIndex]?.subtopics?.[lessonIndex];
    if (!currentLesson) {
      return res.status(404).json({ success: false, message: 'Topic not found' });
    }
    const quizRequiredForCurrent = currentLesson.quizRequired !== false;

    // Check if there is a next topic
    if (sections[nextModuleIndex]?.subtopics?.[nextLessonIndex]) {
      const nextLesson = sections[nextModuleIndex].subtopics[nextLessonIndex];
      const nextTopicId = `lesson-${nextModuleIndex}-${nextLessonIndex}`;

      if (quizRequiredForCurrent) {
        // Return quiz action — quiz content is the CURRENT lesson's theory;
        // nextTopicId/Title still point at the lesson to open after passing.
        return res.json({
          success: true,
          action: 'quiz',
          nextTopicId,
          nextTopicTitle: nextLesson.title || `Module ${nextModuleIndex + 1}, Lesson ${nextLessonIndex + 1}`,
          nextTopicContent: nextLesson.theory || '',
          quizTopicId: topicId,
          quizTopicTitle: currentLesson?.title || `Module ${moduleIndex + 1}, Lesson ${lessonIndex + 1}`,
          quizTopicContent: currentLesson?.theory || '',
        });
      }

      // No quiz required - return next action
      return res.json({
        success: true,
        action: 'next',
        nextTopicId,
        nextTopicTitle: nextLesson.title || `Module ${nextModuleIndex + 1}, Lesson ${nextLessonIndex + 1}`,
        nextTopicContent: nextLesson.theory || '',
      });
    }

    // No NEXT lesson exists. The final lesson still deserves its checkpoint —
    // return the quiz with no successor; the app completes the course after it.
    if (quizRequiredForCurrent) {
      return res.json({
        success: true,
        action: 'quiz',
        nextTopicId: null,
        nextTopicTitle: null,
        nextTopicContent: '',
        quizTopicId: topicId,
        quizTopicTitle: currentLesson?.title || `Module ${moduleIndex + 1}, Lesson ${lessonIndex + 1}`,
        quizTopicContent: currentLesson?.theory || '',
      });
    }

    // No more topics and no quiz needed - course complete
    return res.json({
      success: true,
      action: 'complete',
      nextTopicId: null
    });
  } catch (error: any) {
    logger.error('[Topic] Error getting next:', error.message);
    return res.status(500).json({ success: false, message: 'Failed to get next topic' });
  }
});

/**
 * GET /api/v2/course/:courseId/modules
 * Get topics grouped by module
 */
export const getModulesHandler = asyncWrapper(async (req: Request, res: Response) => {
  const { courseId } = req.params;

  if (!courseId) {
    return res.status(400).json({ success: false, message: 'Course ID required' });
  }

  try {
    // Fetch course
    const course = await prisma.course.findUnique({
      where: { id: courseId },
      select: { content: true }
    });

    if (!course) {
      return res.status(404).json({ success: false, message: 'Course not found' });
    }

    // Parse content
    let courseContent;
    try {
      courseContent = JSON.parse(course.content);
    } catch {
      return res.status(400).json({ success: false, message: 'Invalid course content' });
    }

    // Group by module (supports both content shapes)
    const modules = normalizeContentSections(courseContent).map((module: any, index: number) => ({
      index,
      title: module.title || `Module ${index + 1}`,
      lessonCount: module.subtopics?.length || 0
    }));

    return res.json({
      success: true,
      modules
    });
  } catch (error: any) {
    logger.error('[Modules] Error:', error.message);
    return res.status(500).json({ success: false, message: 'Failed to load modules' });
  }
});
