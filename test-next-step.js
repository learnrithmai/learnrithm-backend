const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

async function testNextStep() {
  try {
    const course = await prisma.course.findUnique({
      where: { id: '6a4400f71df7766e3ba0fc96' },
      select: { content: true }
    });
    
    if (!course) {
      console.log('Course not found');
      return;
    }
    
    const content = JSON.parse(course.content);
    const topicId = 'lesson-0-0'; // Current lesson
    
    // Parse topicId: lesson-moduleIndex-lessonIndex
    const parts = topicId.split('-');
    const moduleIndex = parseInt(parts[1], 10);
    const lessonIndex = parseInt(parts[2], 10);
    
    // Find next lesson
    let nextModuleIndex = moduleIndex;
    let nextLessonIndex = lessonIndex + 1;
    
    // Check if need to move to next module
    if (!content.sections?.[nextModuleIndex]?.subtopics?.[nextLessonIndex]) {
      nextModuleIndex = moduleIndex + 1;
      nextLessonIndex = 0;
    }
    
    // Check if there is a next topic
    if (content.sections?.[nextModuleIndex]?.subtopics?.[nextLessonIndex]) {
      const nextLesson = content.sections[nextModuleIndex].subtopics[nextLessonIndex];
      console.log('Next lesson:', nextLesson.title);
      console.log('quizRequired:', nextLesson.quizRequired);
      console.log('Action should be:', nextLesson.quizRequired !== false ? 'quiz' : 'next');
    }
  } catch (error) {
    console.error('Error:', error.message);
  } finally {
    await prisma.$disconnect();
  }
}

testNextStep();
