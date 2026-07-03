const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

async function updateCourse() {
  try {
    const course = await prisma.course.findUnique({
      where: { id: '6a4400f71df7766e3ba0fc96' },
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
        where: { id: '6a4400f71df7766e3ba0fc96' },
        data: { content: JSON.stringify(content) }
      });
      console.log('✅ Messi course updated with quiz flags');
    } else {
      console.log('Messi course already has quiz flags');
      
      // Show current state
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
    }
  } catch (error) {
    console.error('Error:', error.message);
  } finally {
    await prisma.$disconnect();
  }
}

updateCourse();
