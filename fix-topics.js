/**
 * Temporary script to regenerate topics for a specific course
 * Run with: node fix-topics.js
 */

const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();

async function fixCourseTopics() {
  try {
    console.log('=== Course Topics Fix Script ===\n');

    // The course ID that needs fixing
    const courseId = '6a430cd41002d70527b720df';

    console.log(`Step 1: Fetching course ${courseId}...`);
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
      console.error('❌ Course has no content to regenerate topics from!');
      process.exit(1);
    }

    console.log(`\nStep 2: Checking existing topics...`);
    const existingTopics = await prisma.topic.findMany({
      where: { courseId: courseId }
    });

    console.log(`Found ${existingTopics.length} existing topics`);
    if (existingTopics.length > 0) {
      console.log('Deleting existing topics...');
      await prisma.topic.deleteMany({
        where: { courseId: courseId }
      });
      console.log('✅ Existing topics deleted');
    }

    console.log(`\nStep 3: Regenerating topics from course content...`);

    // Parse course content
    const content = JSON.parse(course.content);
    if (!content.sections || !Array.isArray(content.sections)) {
      console.error('❌ Invalid course content structure!');
      process.exit(1);
    }

    console.log(`Found ${content.sections.length} sections in course content`);

    const topicsToCreate = [];
    let globalOrder = 0;

    // Iterate through sections (modules) and subtopics (lessons)
    content.sections.forEach((section, moduleIndex) => {
      if (!section.subtopics || !Array.isArray(section.subtopics)) {
        console.log(`   Section ${moduleIndex + 1}: No subtopics, skipping`);
        return;
      }

      console.log(`   Section ${moduleIndex + 1}: "${section.title}" - ${section.subtopics.length} lessons`);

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

    console.log(`\nStep 4: Creating ${topicsToCreate.length} topics in database...`);

    if (topicsToCreate.length === 0) {
      console.error('❌ No topics to create!');
      process.exit(1);
    }

    // Create topics one by one to handle large content better
    let createdCount = 0;
    for (const topicData of topicsToCreate) {
      try {
        // Truncate theory if it's too long (MongoDB has document size limits)
        if (topicData.theory && topicData.theory.length > 50000) {
          console.log(`   Truncating theory for "${topicData.title}" (${topicData.theory.length} chars -> 50000 chars)`);
          topicData.theory = topicData.theory.substring(0, 50000) + '...[content truncated]';
        }

        await prisma.topic.create({
          data: topicData
        });
        createdCount++;
        console.log(`   ✅ Created: ${topicData.title}`);
      } catch (error) {
        console.error(`   ❌ Failed to create "${topicData.title}":`, error.message);
      }
    }

    console.log(`\n✅ Successfully created ${createdCount}/${topicsToCreate.length} topics!`);

    console.log(`\nStep 5: Verifying created topics...`);
    const verificationTopics = await prisma.topic.findMany({
      where: { courseId: courseId },
      orderBy: { order: 'asc' }
    });

    console.log(`✅ Verification: Found ${verificationTopics.length} topics in database`);

    console.log(`\n✅ Course topics successfully regenerated!`);
    console.log(`\nTopics summary:`);
    verificationTopics.forEach((topic, index) => {
      console.log(`   ${index + 1}. ${topic.title} (Module ${topic.moduleIndex + 1}, Lesson ${topic.lessonIndex + 1})`);
    });

  } catch (error) {
    console.error('\n❌ Error:', error.message);
    console.error(error.stack);
    process.exit(1);
  } finally {
    await prisma.$disconnect();
    console.log('\n=== Script Complete ===');
  }
}

fixCourseTopics();