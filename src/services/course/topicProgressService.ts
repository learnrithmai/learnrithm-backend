import { prisma } from '@/config/db/prisma';

export interface TopicProgress {
  id: string;
  userId: string;
  courseIdentifier: string;
  lastCompletedTopic: string | null;
  currentTopic: string | null;
  // New fields for course-centric navigation
  currentTopicIndices: string | null;   // Format: "moduleIndex-lessonIndex" (e.g., "0-1")
  lastCompletedIndices: string | null; // Same format
  quizPending: boolean;
  quizRequired: boolean;
}

export interface NextStepResult {
  action: 'quiz' | 'next_topic' | 'final_quiz';
  message: string;
  targetUrl: string;
  targetTopicId: string | null;
  quizConfig: {
    quizType: 'topic' | 'comprehensive';
    topicId: string | null;
    topicsCovered: string[];
  };
  navigation: {
    canGoBack: boolean;
    backTopicId: string | null;
    canSkipQuiz: boolean;
  };
}

export interface Topic {
  id: string;
  title: string;
  isFinalTopic: boolean;
  parentCourseId?: string | null;
  courseIdentifier?: string | null;
  nextTopicId?: string | null;
  previousTopicId?: string | null;
}

/**
 * Get or create topic progress for a user in a course
 */
export async function getOrCreateTopicProgress(
  userId: string,
  courseIdentifier: string,
  currentTopicId: string
): Promise<TopicProgress> {
  const existing = await prisma.topicProgress.findUnique({
    where: {
      userId_courseIdentifier: {
        userId,
        courseIdentifier
      }
    }
  });

  if (existing) {
    return existing;
  }

  // Create new progress record
  return await prisma.topicProgress.create({
    data: {
      userId,
      userEmail: '', // Will be set by middleware
      courseIdentifier,
      currentTopic: currentTopicId,
      lastCompletedTopic: null,
      quizPending: true,
      quizRequired: true
    }
  });
}

/**
 * Update topic progress after completing a topic
 */
export async function updateTopicProgress(
  userId: string,
  courseIdentifier: string,
  completedTopicId: string,
  nextTopicId: string | null
): Promise<TopicProgress> {
  return await prisma.topicProgress.update({
    where: {
      userId_courseIdentifier: {
        userId,
        courseIdentifier
      }
    },
    data: {
      lastCompletedTopic: completedTopicId,
      currentTopic: nextTopicId,
      quizPending: true,
      updatedAt: new Date()
    }
  });
}

/**
 * Determine the next action after completing a topic
 */
export async function determineNextAction(
  currentTopic: Topic,
  userProgress: any
): Promise<NextStepResult> {
  // Validate inputs
  if (!currentTopic) {
    throw new Error('Current topic is required for next action determination');
  }

  if (!userProgress) {
    // Auto-create progress if missing
    userProgress = {
      lastCompletedTopic: null,
      quizRequired: true
    };
  }

  // Check if this is the final topic
  if (currentTopic.isFinalTopic) {
    const courseIdentifier = currentTopic.parentCourseId || currentTopic.courseIdentifier;
    const allTopics = await getAllTopicsInCourse(courseIdentifier || '');

    return {
      action: 'final_quiz',
      message: 'Take comprehensive course quiz',
      targetUrl: `/quiz/comprehensive?courseId=${courseIdentifier}`,
      targetTopicId: null,
      quizConfig: {
        quizType: 'comprehensive',
        topicId: null,
        topicsCovered: allTopics.map(t => t.id)
      },
      navigation: {
        canGoBack: true,
        backTopicId: userProgress.lastCompletedTopic,
        canSkipQuiz: !userProgress.quizRequired
      }
    };
  }

  // All topics get a quiz on themselves
  return {
    action: 'quiz',
    message: `Test your knowledge of ${currentTopic.title}`,
    targetUrl: `/quiz/topic?topicId=${currentTopic.id}`,
    targetTopicId: currentTopic.nextTopicId || null,
    quizConfig: {
      quizType: 'topic',
      topicId: currentTopic.id,
      topicsCovered: []
    },
    navigation: {
      canGoBack: true,
      backTopicId: currentTopic.previousTopicId || null,
      canSkipQuiz: !userProgress.quizRequired
    }
  };
}

/**
 * Get all topics in a course, ordered by topicOrder
 */
async function getAllTopicsInCourse(courseIdentifier: string): Promise<Topic[]> {
  const topics = await prisma.course.findMany({
    where: {
      courseIdentifier
    },
    orderBy: {
      topicOrder: 'asc'
    },
    select: {
      id: true,
      title: true,
      topicOrder: true,
      isFinalTopic: true
    }
  });

  return topics;
}

/**
 * Enhanced progress tracking with new course-centric fields
 * Supports both old topicId format and new indices format
 * @param params - Progress parameters
 * @returns Updated progress record
 */
export async function updateTopicProgressNew(params: {
  userId: string;
  courseIdentifier: string;
  moduleIndex: number;
  lessonIndex: number;
  status: 'in_progress' | 'completed';
  virtualTopicId?: string;
}): Promise<TopicProgress> {
  const { userId, courseIdentifier, moduleIndex, lessonIndex, status, virtualTopicId } = params;
  const topicIndices = `${moduleIndex}-${lessonIndex}`;

  // Generate virtual topic ID if not provided
  const generatedVirtualId = virtualTopicId || `virtual-${courseIdentifier}-${moduleIndex}-${lessonIndex}`;

  try {
    const progress = await prisma.topicProgress.upsert({
      where: {
        userId_courseIdentifier: {
          userId,
          courseIdentifier
        }
      },
      create: {
        userId,
        userEmail: '', // Will be set by middleware
        courseIdentifier,
        // New fields
        currentTopicIndices: topicIndices,
        lastCompletedIndices: status === 'completed' ? topicIndices : null,
        // Keep old fields for backward compatibility
        currentTopic: generatedVirtualId,
        lastCompletedTopic: status === 'completed' ? generatedVirtualId : null,
        quizPending: true,
        quizRequired: true
      },
      update: {
        // New fields
        currentTopicIndices: topicIndices,
        lastCompletedIndices: status === 'completed' ? topicIndices : undefined,
        // Update old fields too for backward compatibility
        currentTopic: generatedVirtualId,
        lastCompletedTopic: status === 'completed' ? generatedVirtualId : undefined,
        updatedAt: new Date()
      }
    });

    console.log(`[ProgressNew] Updated progress for user ${userId}, course ${courseIdentifier}: ${topicIndices} (${status})`);
    return progress;

  } catch (error) {
    console.error('[ProgressNew] Error updating progress:', error);
    throw new Error(`Failed to update progress: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

/**
 * Get progress with both old and new formats
 * Returns progress data in a unified format that works with both systems
 * @param userId - User ID
 * @param courseIdentifier - Course identifier
 * @returns Progress data with unified format
 */
export async function getUnifiedProgress(userId: string, courseIdentifier: string) {
  try {
    const progress = await prisma.topicProgress.findUnique({
      where: {
        userId_courseIdentifier: {
          userId,
          courseIdentifier
        }
      }
    });

    if (!progress) {
      return null;
    }

    // Return unified format that works with both systems
    return {
      ...progress,
      // Parse new format if available
      currentModuleIndex: progress.currentTopicIndices ?
        parseInt(progress.currentTopicIndices.split('-')[0]) : null,
      currentLessonIndex: progress.currentTopicIndices ?
        parseInt(progress.currentTopicIndices.split('-')[1]) : null,
      lastCompletedModuleIndex: progress.lastCompletedIndices ?
        parseInt(progress.lastCompletedIndices.split('-')[0]) : null,
      lastCompletedLessonIndex: progress.lastCompletedIndices ?
        parseInt(progress.lastCompletedIndices.split('-')[1]) : null,
    };

  } catch (error) {
    console.error('[UnifiedProgress] Error getting progress:', error);
    return null;
  }
}

/**
 * Migration helper to backfill new TopicProgress fields
 * Converts old topicId format to new indices format
 * @returns Migration statistics
 */
export async function migrateTopicProgressFields(): Promise<{
  total: number;
  migrated: number;
  failed: number;
  errors: string[];
}> {
  let migrated = 0;
  let failed = 0;
  const errors: string[] = [];

  try {
    const progressRecords = await prisma.topicProgress.findMany({
      where: {
        currentTopic: { not: null },
        OR: [
          { currentTopicIndices: null },
          { lastCompletedIndices: null }
        ]
      }
    });

    console.log(`[Migration] Found ${progressRecords.length} progress records to migrate`);

    for (const record of progressRecords) {
      try {
        // Parse old topic ID format if it's a virtual ID
        const currentMatch = record.currentTopic?.match(/virtual-.*-(\d+)-(\d+)/);
        const lastCompletedMatch = record.lastCompletedTopic?.match(/virtual-.*-(\d+)-(\d+)/);

        if (currentMatch || lastCompletedMatch) {
          const [, currentModule, currentLesson] = currentMatch || [null, null, null];
          const [, lastCompletedModule, lastCompletedLesson] = lastCompletedMatch || [null, null, null];

          await prisma.topicProgress.update({
            where: { id: record.id },
            data: {
              currentTopicIndices: currentMatch ? `${currentModule}-${currentLesson}` : null,
              lastCompletedIndices: lastCompletedMatch ? `${lastCompletedModule}-${lastCompletedLesson}` : null
            }
          });

          migrated++;
          console.log(`[Migration] Migrated progress for user ${record.userId}, course ${record.courseIdentifier}`);
        }

      } catch (error) {
        failed++;
        const errorMsg = `Failed to migrate progress record ${record.id}: ${error instanceof Error ? error.message : 'Unknown error'}`;
        errors.push(errorMsg);
        console.error(`[Migration] ${errorMsg}`);
      }
    }

    console.log(`[Migration] Completed: ${migrated} migrated, ${failed} failed`);

    return {
      total: progressRecords.length,
      migrated,
      failed,
      errors
    };

  } catch (error) {
    console.error('[Migration] Batch migration error:', error);
    return {
      total: 0,
      migrated,
      failed,
      errors: [...errors, `Batch migration failed: ${error instanceof Error ? error.message : 'Unknown error'}`]
    };
  }
}
