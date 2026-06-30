import prisma from '@/config/db/prisma';
import { createCourseBackup } from './backupUtils';

interface CourseGroup {
  [key: string]: any[];
}

export async function migrateCoursesToTopicOrder(): Promise<void> {
  console.log('Starting course migration...');

  // Create backup before migration
  await createCourseBackup();

  const allCourses = await prisma.course.findMany({
    where: {
      courseIdentifier: { not: null }
    }
  });

  // Group by courseIdentifier
  const coursesByIdentifier: CourseGroup = {};
  allCourses.forEach(course => {
    const identifier = course.courseIdentifier || 'unknown';
    if (!coursesByIdentifier[identifier]) {
      coursesByIdentifier[identifier] = [];
    }
    coursesByIdentifier[identifier].push(course);
  });

  let totalUpdated = 0;

  for (const [identifier, courses] of Object.entries(coursesByIdentifier)) {
    // Sort by creation date
    const sortedCourses = courses.sort((a, b) =>
      new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
    );

    // Assign topicOrder and navigation fields
    for (let i = 0; i < sortedCourses.length; i++) {
      const course = sortedCourses[i];
      const isFinal = (i === sortedCourses.length - 1);

      await prisma.course.update({
        where: { id: course.id },
        data: {
          topicOrder: i + 1,
          isFinalTopic: isFinal,
          previousTopicId: i > 0 ? sortedCourses[i - 1].id : null,
          nextTopicId: i < sortedCourses.length - 1 ? sortedCourses[i + 1].id : null,
          parentCourseId: course.courseIdentifier
        }
      });

      totalUpdated++;
    }
  }

  console.log(`Migration complete: ${totalUpdated} courses updated`);
}

// Runner for manual execution
if (require.main === module) {
  migrateCoursesToTopicOrder()
    .then(() => {
      console.log('Migration completed successfully');
      process.exit(0);
    })
    .catch((error) => {
      console.error('Migration failed:', error);
      process.exit(1);
    });
}
