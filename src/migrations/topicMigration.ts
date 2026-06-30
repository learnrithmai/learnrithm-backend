/**
 * Migration: Create topic records for existing courses
 *
 * This script:
 * 1. Fetches all existing courses
 * 2. Parses their content JSON
 * 3. Creates topic records for each subtopic/lesson
 * 4. Skips courses that already have topics
 */

import { prisma } from '../config/db/prisma';
import { createTopicsForCourse } from '../services/course/topicCreationService';

interface Course {
  id: string;
  content: string;
  title: string;
}

export async function up(): Promise<void> {
  console.log('[TopicMigration] Starting topic migration...');

  try {
    // Fetch all courses
    const courses = await prisma.course.findMany({
      select: {
        id: true,
        content: true,
        title: true,
      },
    });

    console.log(`[TopicMigration] Found ${courses.length} courses to process`);

    let successCount = 0;
    let errorCount = 0;
    let skippedCount = 0;

    for (const course of courses) {
      try {
        // Check if topics already exist for this course
        const existingTopics = await prisma.topic.count({
          where: { courseId: course.id },
        });

        if (existingTopics > 0) {
          console.log(`[TopicMigration] Skipping ${course.id} - already has ${existingTopics} topics`);
          skippedCount++;
          continue;
        }

        // Create topics for this course
        const result = await createTopicsForCourse(course.id, course.content);

        if (result.count > 0) {
          console.log(`[TopicMigration] Created ${result.count} topics for course ${course.id} (${course.title})`);
          successCount++;
        } else {
          console.log(`[TopicMigration] No topics created for course ${course.id} - no valid content found`);
          skippedCount++;
        }
      } catch (error) {
        console.error(`[TopicMigration] Error processing course ${course.id}:`, error);
        errorCount++;
      }
    }

    console.log('[TopicMigration] Migration complete:');
    console.log(`  - Successfully migrated: ${successCount} courses`);
    console.log(`  - Skipped (already have topics): ${skippedCount} courses`);
    console.log(`  - Errors: ${errorCount} courses`);
  } catch (error) {
    console.error('[TopicMigration] Migration failed:', error);
    throw error;
  }
}

export async function down(): Promise<void> {
  console.log('[TopicMigration] Rolling back topic migration...');

  try {
    // Delete all topic records (this will cascade delete related records)
    const result = await prisma.topic.deleteMany({});

    console.log(`[TopicMigration] Deleted ${result.count} topic records`);
  } catch (error) {
    console.error('[TopicMigration] Rollback failed:', error);
    throw error;
  }
}

// Run the migration if this file is executed directly
if (require.main === module) {
  up()
    .then(() => {
      console.log('[TopicMigration] Migration completed successfully');
      process.exit(0);
    })
    .catch((error) => {
      console.error('[TopicMigration] Migration failed:', error);
      process.exit(1);
    });
}
