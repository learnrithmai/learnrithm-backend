import { prisma } from '@/config/db/prisma';

export interface CourseContent {
  sections: CourseSection[];
}

export interface CourseSection {
  title: string;
  subtopics: CourseSubtopic[];
}

export interface CourseSubtopic {
  title: string;
  theory: string;
  youtube?: string;
  image?: string;
  done?: boolean;
}

export interface TopicData {
  courseId: string;
  title: string;
  moduleIndex: number;
  lessonIndex: number;
  theory: string;
  youtubeVideoId?: string;
  image?: string;
  order: number;
  lessonCompleted: boolean;
  /** Required by the Topic model (no schema defaults). */
  createdAt: Date;
  updatedAt: Date;
  quizGenerated: boolean;
  quizRequired: boolean;
  quizStatus: string;
}

/**
 * Create topic records from course content JSON
 * This should be called after a course is created
 */
export async function createTopicsForCourse(
  courseId: string,
  courseContent: string
): Promise<{ count: number; topics: any[] }> {
  try {
    // Parse the course content JSON
    const content: CourseContent = JSON.parse(courseContent);

    // Normalize every content shape the apps save to a sections array:
    //   { sections: [...] }          — the mobile app's save shape
    //   [ { title, subtopics } ]     — bare array (web app save shape)
    //   { [mainTopic]: [ {...} ] }   — mainTopic-keyed map (legacy web)
    // Previously only `sections` was recognized, so web-created courses
    // silently got zero Topic rows — which zeroed the mobile course-detail
    // page (topics/quizzes counts, progress bar) since it reads the Topic
    // table exclusively.
    let sections: Array<{ title?: string; subtopics?: any[] }> | null = null;
    if (Array.isArray((content as any)?.sections)) {
      sections = (content as any).sections;
    } else if (Array.isArray(content)) {
      sections = content as any;
    } else if (content && typeof content === "object") {
      const firstArray = Object.values(content).find((v) => Array.isArray(v));
      if (firstArray) sections = firstArray as any;
    }

    if (!sections) {
      console.warn("[TopicCreation] No sections found in course content");
      return { count: 0, topics: [] };
    }

    const topicsToCreate: TopicData[] = [];
    let globalOrder = 0;

    // Iterate through sections (modules) and subtopics (lessons)
    sections.forEach((section: any, moduleIndex: number) => {
      if (!section.subtopics || !Array.isArray(section.subtopics)) {
        return;
      }

      (section.subtopics as any[]).forEach((subtopic: any, lessonIndex: number) => {
        topicsToCreate.push({
          courseId,
          title: subtopic.title || `Lesson ${lessonIndex + 1}`,
          moduleIndex,
          lessonIndex,
          theory: subtopic.theory || '',
          youtubeVideoId: subtopic.youtube || '',
          image: subtopic.image || '',
          order: globalOrder++,
          lessonCompleted: subtopic.done || false,
          // Required by the Topic model with NO defaults — createMany was
          // failing validation on every course creation ("createdAt is
          // missing", then it would have hit the rest).
          createdAt: new Date(),
          updatedAt: new Date(),
          quizGenerated: false,
          quizRequired: false,
          quizStatus: '',
        });
      });
    });

    if (topicsToCreate.length === 0) {
      console.warn('[TopicCreation] No topics to create for course:', courseId);
      return { count: 0, topics: [] };
    }

    // Batch create all topics
    const createdTopics = await prisma.topic.createMany({
      data: topicsToCreate as any,
    });

    console.log(`[TopicCreation] Created ${createdTopics.count} topics for course ${courseId}`);

    // Fetch and return the created topics for verification
    const topics = await prisma.topic.findMany({
      where: { courseId },
      orderBy: { order: 'asc' },
    });

    return { count: createdTopics.count, topics };
  } catch (error) {
    console.error('[TopicCreation] Error creating topics:', error);
    throw error;
  }
}

/**
 * Safe topic creation that doesn't fail course creation
 * This function creates topics but continues even if individual topics fail
 * @param courseId - Course ID
 * @param courseContent - JSON string of course content
 * @returns Object with creation statistics
 */
export async function safeCreateTopics(
  courseId: string,
  courseContent: string
): Promise<{
  total: number;
  created: number;
  failed: number;
  success: boolean;
  errors: string[];
  topics: any[];
}> {
  let topicsCreated = 0;
  let topicsFailed = 0;
  const errors: string[] = [];
  const createdTopics: any[] = [];

  try {
    // Input validation
    if (!courseId || typeof courseId !== 'string' || courseId.trim() === '') {
      throw new Error('Invalid course ID');
    }

    if (!courseContent || typeof courseContent !== 'string' || courseContent.trim() === '') {
      return {
        total: 0,
        created: 0,
        failed: 0,
        success: false,
        errors: ['Invalid course content'],
        topics: []
      };
    }

    // Parse the course content JSON
    let content: CourseContent;
    try {
      content = JSON.parse(courseContent);
    } catch (parseError) {
      return {
        total: 0,
        created: 0,
        failed: 0,
        success: false,
        errors: [`Failed to parse course content: ${parseError instanceof Error ? parseError.message : 'Invalid JSON'}`],
        topics: []
      };
    }

    if (!content.sections || !Array.isArray(content.sections)) {
      console.warn('[SafeTopicCreation] No sections found in course content');
      return { total: 0, created: 0, failed: 0, success: true, errors: [], topics: [] };
    }

    let totalTopics = 0;

    // Iterate through sections (modules) and subtopics (lessons)
    for (let moduleIndex = 0; moduleIndex < content.sections.length; moduleIndex++) {
      const section = content.sections[moduleIndex];

      // Validate section structure
      if (!section || typeof section !== 'object') {
        console.warn(`[SafeTopicCreation] Skipping invalid section at index ${moduleIndex}`);
        continue;
      }

      if (!section.subtopics || !Array.isArray(section.subtopics)) {
        console.warn(`[SafeTopicCreation] Section ${moduleIndex} has no subtopics array`);
        continue;
      }

      for (let lessonIndex = 0; lessonIndex < section.subtopics.length; lessonIndex++) {
        const subtopic = section.subtopics[lessonIndex];

        // Validate subtopic structure
        if (!subtopic || typeof subtopic !== 'object') {
          console.warn(`[SafeTopicCreation] Skipping invalid subtopic at ${moduleIndex}-${lessonIndex}`);
          topicsFailed++;
          errors.push(`Invalid subtopic structure at ${moduleIndex}-${lessonIndex}`);
          continue;
        }

        totalTopics++;

        try {
          // Create topic individually to handle failures gracefully
          const topic = await prisma.topic.create({
            data: {
              courseId,
              title: subtopic.title || `Lesson ${lessonIndex + 1}`,
              theory: subtopic.theory || '',
              youtubeVideoId: subtopic.youtube || '',
              image: subtopic.image || '',
              moduleIndex,
              lessonIndex,
              order: moduleIndex * 100 + lessonIndex,
              lessonCompleted: subtopic.done || false,
            } as any
          });

          topicsCreated++;
          createdTopics.push(topic);
          console.log(`[SafeTopicCreation] Created topic ${moduleIndex}-${lessonIndex} for course ${courseId}`);

        } catch (error) {
          topicsFailed++;
          const errorMsg = `Failed to create topic ${moduleIndex}-${lessonIndex}: ${error instanceof Error ? error.message : 'Unknown error'}`;
          errors.push(errorMsg);
          console.warn(`[SafeTopicCreation] ${errorMsg}`);
          // Continue with next topic instead of failing entire course creation
        }
      }
    }

    const success = topicsFailed === 0;
    console.log(`[SafeTopicCreation] Completed for course ${courseId}: ${topicsCreated}/${totalTopics} created, ${topicsFailed} failed`);

    return {
      total: totalTopics,
      created: topicsCreated,
      failed: topicsFailed,
      success,
      errors,
      topics: createdTopics
    };

  } catch (error) {
    console.error('[SafeTopicCreation] Batch topic creation error:', error);
    return {
      total: 0,
      created: topicsCreated,
      failed: topicsFailed,
      success: false,
      errors: [...errors, `Batch creation failed: ${error instanceof Error ? error.message : 'Unknown error'}`],
      topics: createdTopics
    };
  }
}

/**
 * Get all topics for a course with progress tracking
 */
export async function getCourseTopics(courseId: string, userId?: string) {
  const topics = await prisma.topic.findMany({
    where: { courseId },
    orderBy: { order: 'asc' },
  });

  // If userId is provided, fetch user progress for each topic
  let topicsWithProgress = topics;

  if (userId) {
    // TODO: Add user progress tracking when we have a user progress system
    topicsWithProgress = topics;
  }

  return topicsWithProgress;
}

/**
 * Get a single topic by ID
 */
export async function getTopic(topicId: string) {
  return await prisma.topic.findUnique({
    where: { id: topicId },
  });
}

/**
 * Mark a topic/lesson as completed
 */
export async function completeTopic(topicId: string, userId: string) {
  const topic = await prisma.topic.findUnique({
    where: { id: topicId },
  });

  if (!topic) {
    throw new Error('Topic not found');
  }

  const updatedTopic = await prisma.topic.update({
    where: { id: topicId },
    data: {
      lessonCompleted: true,
    },
  });

  return updatedTopic;
}

/**
 * Get the next topic after the current one
 */
export async function getNextTopic(currentTopicId: string) {
  const currentTopic = await prisma.topic.findUnique({
    where: { id: currentTopicId },
  });

  if (!currentTopic) {
    throw new Error('Current topic not found');
  }

  const nextTopic = await prisma.topic.findFirst({
    where: {
      courseId: currentTopic.courseId,
      order: {
        gt: currentTopic.order,
      },
    },
    orderBy: {
      order: 'asc',
    },
  });

  return nextTopic;
}

/**
 * Get all topics in a course grouped by module
 */
export async function getTopicsByModule(courseId: string) {
  const topics = await prisma.topic.findMany({
    where: { courseId },
    orderBy: [{ moduleIndex: 'asc' }, { lessonIndex: 'asc' }],
  });

  // Group by module
  const modules: Map<number, any[]> = new Map();

  topics.forEach((topic) => {
    const moduleIdx = Number(topic.moduleIndex);
    if (!modules.has(moduleIdx)) {
      modules.set(moduleIdx, []);
    }
    modules.get(moduleIdx)!.push(topic);
  });

  return Object.fromEntries(modules);
}
