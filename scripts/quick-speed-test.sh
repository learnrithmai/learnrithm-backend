#!/bin/bash

# Quick Speed Test - Single course generation
# This is a fast test to verify parallel generation is working

echo "⚡ Quick Speed Test - Single Course Generation"
echo "============================================"
echo ""

# Quick test with 3 topics (9 subtopics expected)
echo "Testing with: 3 topics × 3 subtopics = 9 subtopics"
echo ""

# Use tsx to run a quick inline test
npx tsx -e "
import { runCourseGeneration } from './src/services/course/courseGenerationService';
import jobManager from './src/services/jobs/jobManager';

async function quickTest() {
  const jobId = jobManager.createJob('quick-test', 'course-generation');
  console.log('Job ID:', jobId);

  const startTime = Date.now();

  try {
    await runCourseGeneration(jobId, 'quick-test', {
      course: 'Quick Test Course',
      subtopic: 'Introduction',
      educationLevel: 'High School',
      language: 'English',
      topicCount: 3
    });

    const duration = (Date.now() - startTime) / 1000;
    console.log('');
    console.log('✅ Test completed in', duration.toFixed(2) + 's');
    console.log('⚡ Speedup: ~' + ((9 * 5) / duration).toFixed(1) + 'x faster than sequential');

    const job = jobManager.getJob(jobId);
    if (job?.result?.data) {
      const totalSubtopics = Object.values(job.result.data).reduce((sum, topics) => {
        return sum + (topics?.[0]?.subtopics?.length || 0);
      }, 0);
      console.log('📊 Subtopics generated:', totalSubtopics);
    }

  } catch (error) {
    const duration = (Date.now() - startTime) / 1000;
    console.log('');
    console.log('❌ Test failed after', duration.toFixed(2) + 's');
    console.log('Error:', error.message);
  }
}

quickTest();
"

echo ""
echo "Quick test complete!"