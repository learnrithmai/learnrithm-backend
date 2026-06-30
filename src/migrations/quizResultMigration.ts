import prisma from '@/config/db/prisma';
import { createQuizResultBackup } from './backupUtils';

export async function migrateQuizResults(): Promise<void> {
  console.log('Starting QuizResult migration...');

  // Create backup
  await createQuizResultBackup();

  const existingQuizResults = await prisma.quizResult.findMany({
    where: {
      quizType: null
    }
  });

  let totalUpdated = 0;

  for (const quizResult of existingQuizResults) {
    // Determine associated course by topic/courseIdentifier
    const associatedCourse = await prisma.course.findFirst({
      where: {
        OR: [
          { courseIdentifier: quizResult.topic },
          { title: quizResult.topic }
        ]
      },
      select: { topicOrder: true, courseIdentifier: true, id: true }
    });

    await prisma.quizResult.update({
      where: { id: quizResult.id },
      data: {
        quizType: 'topic',
        topicsCovered: JSON.stringify([associatedCourse?.courseIdentifier || quizResult.topic]),
        topicOrder: associatedCourse?.topicOrder || 1
      }
    });

    totalUpdated++;
  }

  console.log(`Migration complete: ${totalUpdated} quiz results updated`);
}

// Runner for manual execution
if (require.main === module) {
  migrateQuizResults()
    .then(() => {
      console.log('Migration completed successfully');
      process.exit(0);
    })
    .catch((error) => {
      console.error('Migration failed:', error);
      process.exit(1);
    });
}
