const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

async function updateCourse() {
  try {
    const course = await prisma.course.findUnique({
      where: { id: '6a43fa72dc6dad7c755c0009' },
      select: { id: true, content: true }
    });
    
    if (!course) {
      console.log('Course not found');
      return;
    }
    
    const content = JSON.parse(course.content);
    let updated = false;
    
    if (content.sections) {
      content.sections.forEach((section) => {
        if (section.subtopics) {
          section.subtopics.forEach((subtopic) => {
            if (subtopic.quizRequired === undefined) {
              subtopic.quizRequired = true;
              subtopic.quizGenerated = false;
              updated = true;
            }
          });
        }
      });
    }
    
    if (updated) {
      await prisma.course.update({
        where: { id: '6a43fa72dc6dad7c755c0009' },
        data: { content: JSON.stringify(content) }
      });
      console.log('✅ Course updated with quiz flags');
    } else {
      console.log('Course already has quiz flags');
    }
  } catch (error) {
    console.error('Error:', error.message);
  } finally {
    await prisma.$disconnect();
  }
}

updateCourse();
