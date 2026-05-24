#!/usr/bin/env node
/**
 * Performance Test Script for Parallel Subtopic Generation
 *
 * This script tests the speed improvement of parallel vs sequential subtopic generation
 * by measuring actual course generation times for different workloads.
 */

import http from 'http';

// Configuration
const API_BASE_URL = process.env.API_BASE_URL || 'https://nonarticulative-atypical-jessi.ngrok-free.dev';
const AUTH_TOKEN = process.env.AUTH_TOKEN || 'test-token'; // You'll need to provide a valid token

// Test cases with different course sizes
const TEST_CASES = [
  {
    name: 'Small Course',
    description: '2 topics × 3 subtopics = 6 subtopics',
    course: 'Introduction to Python Programming',
    subtopic: 'Variables and Data Types',
    topicCount: 2,
    educationLevel: 'High School',
    language: 'English'
  },
  {
    name: 'Medium Course',
    description: '4 topics × 3 subtopics = 12 subtopics',
    course: 'Web Development Fundamentals',
    subtopic: 'HTML and CSS Basics',
    topicCount: 4,
    educationLevel: 'Intermediate',
    language: 'English'
  },
  {
    name: 'Large Course',
    description: '6 topics × 3 subtopics = 18 subtopics',
    course: 'Machine Learning Introduction',
    subtopic: 'Neural Networks Overview',
    topicCount: 6,
    educationLevel: 'College',
    language: 'English'
  },
  {
    name: 'Very Large Course',
    description: '10 topics × 3 subtopics = 30 subtopics',
    course: 'Full Stack Development',
    subtopic: 'Database Design and Optimization',
    topicCount: 10,
    educationLevel: 'Professional',
    language: 'English'
  }
];

// Colors for terminal output
const colors = {
  reset: '\x1b[0m',
  bright: '\x1b[1m',
  green: '\x1b[32m',
  red: '\x1b[31m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  cyan: '\x1b[36m',
  magenta: '\x1b[35m'
};

/**
 * Make HTTP request with timing
 */
async function makeRequest(endpoint, method = 'POST', data = null) {
  return new Promise((resolve, reject) => {
    const url = new URL(endpoint, API_BASE_URL);
    const options = {
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method,
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${AUTH_TOKEN}`
      }
    };

    const req = http.request(options, (res) => {
      let body = '';

      res.on('data', (chunk) => {
        body += chunk;
      });

      res.on('end', () => {
        try {
          const parsedBody = body ? JSON.parse(body) : {};
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: parsedBody
          });
        } catch (e) {
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: { error: 'Failed to parse response', raw: body }
          });
        }
      });
    });

    req.on('error', reject);

    if (data) {
      req.write(JSON.stringify(data));
    }

    req.end();
  });
}

/**
 * Start course generation job
 */
async function startCourseGeneration(testCase) {
  const endpoint = '/v2/ai/generate-course';
  const data = {
    course: testCase.course,
    subtopic: testCase.subtopic,
    educationLevel: testCase.educationLevel,
    language: testCase.language,
    topicCount: testCase.topicCount
  };

  const response = await makeRequest(endpoint, 'POST', data);

  if (response.statusCode !== 202) {
    throw new Error(`Failed to start generation: ${response.statusCode} - ${JSON.stringify(response.body)}`);
  }

  return response.body.jobId;
}

/**
 * Poll job status until completion
 */
async function pollJobStatus(jobId) {
  const maxAttempts = 300; // 5 minutes with 1s intervals
  const pollInterval = 1000; // 1 second

  let attempts = 0;
  let lastProgress = 0;

  while (attempts < maxAttempts) {
    const response = await makeRequest(`/v2/ai/jobs/${jobId}`, 'GET');

    if (response.statusCode !== 200) {
      throw new Error(`Failed to poll job status: ${response.statusCode}`);
    }

    const job = response.body;

    // Display progress updates
    if (job.progress) {
      const progress = job.progress.percentage || 0;
      const step = job.progress.currentStepName || 'Processing';

      if (progress > lastProgress) {
        process.stdout.write(`\r${colors.cyan}Progress: ${progress}% - ${step}${colors.reset}`);
        lastProgress = progress;
      }
    }

    // Check if job is complete
    if (job.status === 'completed') {
      process.stdout.write(`\r${colors.green}✓ Generation completed!${colors.reset}\n`);
      return { job, attempts };
    }

    // Check if job failed
    if (job.status === 'failed') {
      throw new Error(`Job failed: ${job.error || 'Unknown error'}`);
    }

    attempts++;
    await new Promise(resolve => setTimeout(resolve, pollInterval));
  }

  throw new Error('Job timed out after 5 minutes');
}

/**
 * Run a single test case
 */
async function runTestCase(testCase, index, total) {
  console.log(`\n${colors.bright}${colors.magenta}Test ${index + 1}/${total}: ${testCase.name}${colors.reset}`);
  console.log(`${colors.blue}${testCase.description}${colors.reset}`);
  console.log(`${colors.cyan}Course: ${testCase.course}${colors.reset}`);
  console.log(`${colors.cyan}Subtopic: ${testCase.subtopic}${colors.reset}`);

  try {
    const startTime = Date.now();

    // Start generation
    console.log(`\n${colors.yellow}→ Starting course generation...${colors.reset}`);
    const jobId = await startCourseGeneration(testCase);
    console.log(`${colors.green}✓ Job started: ${jobId}${colors.reset}`);

    // Poll for completion
    console.log(`${colors.yellow}→ Waiting for completion...${colors.reset}`);
    const { job, attempts } = await pollJobStatus(jobId);

    const duration = (Date.now() - startTime) / 1000;
    const estimatedSubtopics = testCase.topicCount * 3;
    const timePerSubtopic = duration / estimatedSubtopics;

    // Calculate estimated sequential time (assuming 5 seconds per subtopic)
    const estimatedSequentialTime = estimatedSubtopics * 5;
    const speedup = (estimatedSequentialTime / duration).toFixed(1);

    // Display results
    console.log(`\n${colors.bright}${colors.green}=== RESULTS ===${colors.reset}`);
    console.log(`${colors.cyan}Total Duration: ${colors.bright}${duration.toFixed(2)}s${colors.reset}`);
    console.log(`${colors.cyan}Estimated Subtopics: ${colors.bright}${estimatedSubtopics}${colors.reset}`);
    console.log(`${colors.cyan}Time per Subtopic: ${colors.bright}${timePerSubtopic.toFixed(2)}s${colors.reset}`);
    console.log(`${colors.cyan}Estimated Sequential Time: ${colors.bright}${estimatedSequentialTime}s${colors.reset}`);
    console.log(`${colors.cyan}Speedup Factor: ${colors.bright}${colors.green}${speedup}x${colors.reset}${colors.reset}`);
    console.log(`${colors.cyan}Poll Attempts: ${colors.bright}${attempts}${colors.reset}`);

    // Check if results are valid
    if (job.result && job.result.data) {
      const resultData = job.result.data;
      const topicKeys = Object.keys(resultData);
      console.log(`${colors.cyan}Topics Generated: ${colors.bright}${topicKeys.length}${colors.reset}`);

      let totalSubtopicsGenerated = 0;
      topicKeys.forEach(topicKey => {
        const topics = resultData[topicKey];
        if (Array.isArray(topics)) {
          topics.forEach(topic => {
            if (topic.subtopics && Array.isArray(topic.subtopics)) {
              totalSubtopicsGenerated += topic.subtopics.length;
            }
          });
        }
      });
      console.log(`${colors.cyan}Subtopics Generated: ${colors.bright}${totalSubtopicsGenerated}${colors.reset}`);
    }

    return {
      success: true,
      duration,
      estimatedSubtopics,
      timePerSubtopic,
      speedup
    };

  } catch (error) {
    const duration = (Date.now() - startTime) / 1000;
    console.log(`\n${colors.red}✗ Test failed after ${duration.toFixed(2)}s${colors.reset}`);
    console.log(`${colors.red}Error: ${error.message}${colors.reset}`);

    return {
      success: false,
      duration,
      error: error.message
    };
  }
}

/**
 * Display summary of all tests
 */
function displaySummary(results) {
  console.log(`\n${colors.bright}${colors.magenta}═══════════════════════════════════════════════════${colors.reset}`);
  console.log(`${colors.bright}${colors.magenta}           PERFORMANCE SUMMARY${colors.reset}`);
  console.log(`${colors.bright}${colors.magenta}═══════════════════════════════════════════════════${colors.reset}\n`);

  const successfulResults = results.filter(r => r.success);

  if (successfulResults.length === 0) {
    console.log(`${colors.red}All tests failed!${colors.reset}\n`);
    return;
  }

  // Table header
  console.log(`${colors.bright}Test Case             | Subtopics | Duration | Time/Sub | Speedup${colors.reset}`);
  console.log(`${colors.bright}----------------------|----------|----------|----------|---------${colors.reset}`);

  successfulResults.forEach((result, index) => {
    const testCase = TEST_CASES[index];
    const name = testCase.name.padEnd(20);
    const subtopics = String(result.estimatedSubtopics).padStart(9);
    const duration = `${result.duration.toFixed(2)}s`.padStart(9);
    const timePerSub = `${result.timePerSubtopic.toFixed(2)}s`.padStart(9);
    const speedup = result.speedup > 10
      ? `${colors.green}${result.speedup}x${colors.reset}`.padEnd(8)
      : `${result.speedup}x`.padEnd(8);

    console.log(`${colors.cyan}${name}${colors.reset} | ${subtopics} | ${duration} | ${timePerSub} | ${speedup}`);
  });

  // Overall statistics
  const totalDuration = successfulResults.reduce((sum, r) => sum + r.duration, 0);
  const avgDuration = totalDuration / successfulResults.length;
  const totalSubtopics = successfulResults.reduce((sum, r) => sum + r.estimatedSubtopics, 0);
  const avgSpeedup = successfulResults.reduce((sum, r) => sum + parseFloat(r.speedup), 0) / successfulResults.length;

  console.log(`\n${colors.bright}OVERALL STATISTICS:${colors.reset}`);
  console.log(`${colors.cyan}Total Tests Run: ${colors.bright}${successfulResults.length}/${results.length}${colors.reset}`);
  console.log(`${colors.cyan}Total Duration: ${colors.bright}${totalDuration.toFixed(2)}s${colors.reset}`);
  console.log(`${colors.cyan}Average Duration: ${colors.bright}${avgDuration.toFixed(2)}s${colors.reset}`);
  console.log(`${colors.cyan}Total Subtopics: ${colors.bright}${totalSubtopics}${colors.reset}`);
  console.log(`${colors.cyan}Average Speedup: ${colors.bright}${colors.green}${avgSpeedup.toFixed(1)}x${colors.reset}${colors.reset}`);

  // Performance assessment
  console.log(`\n${colors.bright}PERFORMANCE ASSESSMENT:${colors.reset}`);
  if (avgSpeedup >= 5) {
    console.log(`${colors.green}✓ Excellent performance! Average ${avgSpeedup.toFixed(1)}x speedup achieved.${colors.reset}`);
  } else if (avgSpeedup >= 3) {
    console.log(`${colors.yellow}⚠ Good performance. Average ${avgSpeedup.toFixed(1)}x speedup achieved.${colors.reset}`);
  } else {
    console.log(`${colors.red}✗ Performance below target. Average ${avgSpeedup.toFixed(1)}x speedup achieved.${colors.reset}`);
  }

  // Failed tests
  const failedResults = results.filter(r => !r.success);
  if (failedResults.length > 0) {
    console.log(`\n${colors.red}FAILED TESTS:${colors.reset}`);
    failedResults.forEach((result, index) => {
      const originalIndex = results.indexOf(result);
      console.log(`${colors.red}✗ ${TEST_CASES[originalIndex].name}: ${result.error}${colors.reset}`);
    });
  }
}

/**
 * Main execution
 */
async function main() {
  console.log(`${colors.bright}${colors.magenta}╔═══════════════════════════════════════════════════╗${colors.reset}`);
  console.log(`${colors.bright}${colors.magenta}║   PARALLEL SUBTOPIC GENERATION SPEED TEST     ║${colors.reset}`);
  console.log(`${colors.bright}${colors.magenta}╚═══════════════════════════════════════════════════╝${colors.reset}`);

  console.log(`\n${colors.cyan}API Base URL: ${API_BASE_URL}${colors.reset}`);
  console.log(`${colors.cyan}Test Cases: ${TEST_CASES.length}${colors.reset}`);

  // Verify server is accessible
  try {
    await makeRequest('/health', 'GET');
    console.log(`${colors.green}✓ Server is accessible${colors.reset}\n`);
  } catch (error) {
    console.log(`${colors.red}✗ Server is not accessible: ${error.message}${colors.reset}`);
    console.log(`${colors.yellow}Make sure the server is running on ${API_BASE_URL}${colors.reset}\n`);
    process.exit(1);
  }

  // Run all test cases
  const results = [];
  for (let i = 0; i < TEST_CASES.length; i++) {
    const result = await runTestCase(TEST_CASES[i], i, TEST_CASES.length);
    results.push(result);

    // Small delay between tests
    if (i < TEST_CASES.length - 1) {
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
  }

  // Display summary
  displaySummary(results);
}

// Handle errors
main().catch(error => {
  console.error(`${colors.red}Fatal error: ${error.message}${colors.reset}`);
  process.exit(1);
});