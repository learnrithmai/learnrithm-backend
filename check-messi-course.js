const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

async function checkCourse() {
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
    
    if (content.sections) {
      content.sections.forEach((section, i) => {
        console.log(`Section ${i}: ${section.title}`);
        if (section.subtopics) {
          section.subtopics.forEach((subtopic, j) => {
            console.log(`  Lesson ${j}: ${subtopic.title}`);
            console.log(`    quizRequired: ${subtopic.quizRequired}`);
          });
        }
      });
    }
  } catch (error) {
    console.error('Error:', error.message);
  } finally {
    await prisma.$disconnect();
  }
}

checkCourse();
