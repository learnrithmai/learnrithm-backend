/**
 * Fix topics for the NEW course that was just created
 */

const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();

async function fixNewCourse() {
  try {
    const courseId = '6a43c3d2001dbc438c8bb51f';

    console.log('=== Fixing NEW Course Topics ===\n');
    console.log(`Course ID: ${courseId}`);

    const course = await prisma.course.findUnique({
      where: { id: courseId },
      select: { id: true, title: true, content: true, metadata: true }
    });

    if (!course) {
      console.error('❌ Course not found!');
      process.exit(1);
    }

    console.log(`✅ Found course: ${course.title}`);
    console.log(`   Has content: ${course.content ? 'Yes' : 'No'}`);

    if (!course.content) {
      console.error('❌ Course has no content!');
      process.exit(1);
    }

    // Check existing topics
    const existingTopics = await prisma.topic.findMany({
      where: { courseId: courseId }
    });
    console.log(`   Existing topics: ${existingTopics.length}`);

    // Delete if any exist
    if (existingTopics.length > 0) {
      await prisma.topic.deleteMany({ where: { courseId } });
      console.log('✅ Deleted existing topics');
    }

    // Parse and create topics
    const content = JSON.parse(course.content);
    const topicsToCreate = [];
    let globalOrder = 0;

    content.sections.forEach((section, moduleIndex) => {
      if (!section.subtopics || !Array.isArray(section.subtopics)) return;

      console.log(`   Module ${moduleIndex + 1}: ${section.title} - ${section.subtopics.length} lessons`);

      section.subtopics.forEach((subtopic, lessonIndex) => {
        topicsToCreate.push({
          courseId,
          title: subtopic.title || `Lesson ${lessonIndex + 1}`,
          moduleIndex,
          lessonIndex,
          theory: subtopic.theory || '',
          youtubeVideoId: subtopic.youtube || '',
          image: subtopic.image || '',
          order: globalOrder++,
          lessonCompleted: subtopic.done || false,
        });
      });
    });

    console.log(`\n✅ Creating ${topicsToCreate.length} topics...`);

    let createdCount = 0;
    for (const topicData of topicsToCreate) {
      try {
        if (topicData.theory && topicData.theory.length > 50000) {
          topicData.theory = topicData.theory.substring(0, 50000) + '...[truncated]';
        }

        await prisma.topic.create({ data: topicData });
        createdCount++;
        console.log(`   ✅ ${topicData.title}`);
      } catch (error) {
        console.error(`   ❌ ${topicData.title}: ${error.message}`);
      }
    }

    console.log(`\n✅ Created ${createdCount}/${topicsToCreate.length} topics!`);

    // Verify
    const verification = await prisma.topic.findMany({
      where: { courseId },
      orderBy: { order: 'asc' }
    });
    console.log(`✅ Verification: ${verification.length} topics in database`);

  } catch (error) {
    console.error('❌ Error:', error.message);
    process.exit(1);
  } finally {
    await prisma.$disconnect();
    console.log('\n=== Complete ===');
  }
}

fixNewCourse();