const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

async function checkCourse() {
  try {
    const course = await prisma.course.findUnique({
      where: { id: '6a43fa72dc6dad7c755c0009' },
      select: { content: true }
    });
    
    if (!course) {
      console.log('Course not found');
      return;
    }
    
    const content = JSON.parse(course.content);
    
    if (content.sections) {
      content.sections.forEach((section, i) => {
        console.log(`\nSection ${i}: ${section.title}`);
        if (section.subtopics) {
          section.subtopics.forEach((subtopic, j) => {
            console.log(`  Lesson ${j}: ${subtopic.title}`);
            console.log(`    quizRequired: ${subtopic.quizRequired}`);
            console.log(`    quizGenerated: ${subtopic.quizGenerated}`);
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
