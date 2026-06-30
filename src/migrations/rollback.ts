import prisma from '@/config/db/prisma';

export async function rollbackQuizFlowMigration(): Promise<void> {
  console.log('Starting rollback...');

  // Reset new fields in Course model to default values
  const courseUpdate = await prisma.course.updateMany({
    data: {
      isFinalTopic: false,
      topicOrder: null,
      previousTopicId: null,
      nextTopicId: null,
      parentCourseId: null
    }
  });
  console.log(`Rolled back ${courseUpdate.count} courses`);

  // Remove new fields from QuizResult model
  const quizUpdate = await prisma.quizResult.updateMany({
    data: {
      quizType: null,
      topicsCovered: null,
      topicOrder: null
    }
  });
  console.log(`Rolled back ${quizUpdate.count} quiz results`);

  // Drop TopicProgress table
  const progressDelete = await prisma.topicProgress.deleteMany({});
  console.log(`Deleted ${progressDelete.count} topic progress records`);

  console.log('Rollback completed');
}

// Runner for manual execution
if (require.main === module) {
  rollbackQuizFlowMigration()
    .then(() => {
      console.log('Rollback completed successfully');
      process.exit(0);
    })
    .catch((error) => {
      console.error('Rollback failed:', error);
      process.exit(1);
    });
}
