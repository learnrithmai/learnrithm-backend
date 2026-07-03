const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

async function checkCourse() {
  try {
    const course = await prisma.course.findUnique({
      where: { id: '6a43fa72dc6dad7c755c0009' },
      select: { id: true, title: true, content: true }
    });
    
    if (!course) {
      console.log('Course not found');
      return;
    }
    
    console.log('Course:', course.title);
    console.log('Content length:', course.content.length);
    
    const content = JSON.parse(course.content);
    console.log('Has sections?', !!content.sections);
    console.log('Sections count:', content.sections?.length || 0);
    
    if (content.sections) {
      content.sections.forEach((section, i) => {
        console.log(`Section ${i}: ${section.title}`);
        console.log(`  Subtopics: ${section.subtopics?.length || 0}`);
        if (section.subtopics && section.subtopics.length > 0) {
          console.log(`  First subtopic: ${section.subtopics[0].title}`);
          console.log(`  Has theory?`, !!section.subtopics[0].theory);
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
