# Parallel Subtopic Generation Speed Test

This directory contains scripts to test the performance of the parallel subtopic content generation system.

## 🚀 Quick Start

### Option 1: Direct Function Testing (Recommended)
Tests the internal functions directly without needing the HTTP server:

```bash
# Run the speed test
npm run test:speed

# Or run the shell script directly
./scripts/run-speed-test.sh

# Or run with tsx directly
npx tsx scripts/test-parallel-speed.ts
```

### Option 2: HTTP API Testing
Tests the actual API endpoints (requires server to be running):

```bash
# Set your API configuration
export API_BASE_URL="https://your-api-url.com"
export AUTH_TOKEN="your-auth-token"

# Run the HTTP test
node scripts/test-parallel-speed.js
```

## 📊 Test Cases

The script runs 4 different test cases to measure performance across different workloads:

1. **Small Course**: 2 topics × 3 subtopics = 6 subtopics
2. **Medium Course**: 4 topics × 3 subtopics = 12 subtopics
3. **Large Course**: 6 topics × 3 subtopics = 18 subtopics
4. **Very Large Course**: 10 topics × 3 subtopics = 30 subtopics

## 📈 What Gets Measured

- **Total Duration**: How long each course generation takes
- **Time per Subtopic**: Average time to generate one subtopic
- **Speedup Factor**: Comparison vs estimated sequential time
- **Topics Generated**: Number of topics successfully created
- **Subtopics Generated**: Total subtopics with content
- **Success Rate**: Percentage of successful subtopic generations

## 🎯 Performance Targets

- **Expected Speedup**: 5-10x faster than sequential processing
- **Target Time per Subtopic**: < 1 second (parallel vs 5 seconds sequential)
- **Target Large Course Time**: 15-30 seconds (vs 150 seconds sequential)

## 📋 Sample Output

```
Test 1/4: Small Course
2 topics × 3 subtopics = 6 subtopics
Course: Introduction to Python Programming
Subtopic: Variables and Data Types

→ Starting generation...
✓ Job started: job_1234567890_abc123
→ Waiting for completion...
Progress: 90% - Generated 6/6 subtopics
✓ Generation completed!

=== RESULTS ===
Total Duration: 8.45s
Estimated Subtopics: 6
Time per Subtopic: 1.41s
Estimated Sequential Time: 30s
Speedup Factor: 3.6x

Test 2/4: Medium Course
...
```

## 🛠️ Troubleshooting

### Test fails with "Server not accessible"
- For HTTP API testing: Make sure your server is running on the specified URL
- For direct testing: Ensure all dependencies are installed (`npm install`)

### Test fails with "Auth failed"
- Provide a valid AUTH_TOKEN environment variable
- Ensure your token has the necessary permissions

### Performance is slower than expected
- Check if OpenAI API is experiencing rate limiting
- Verify network connectivity to OpenAI
- Check server logs for any errors
- Ensure the ConcurrencyLimiter is being used (check logs for "parallel generation")

### All tests fail
- Check that your OpenAI API key is configured correctly
- Verify the server can connect to the database
- Check server logs for detailed error messages

## 🔧 Customization

### Modify Test Cases
Edit the `TEST_CASES` array in the script to add custom test scenarios:

```typescript
const TEST_CASES = [
  {
    name: 'Custom Test',
    description: '5 topics × 2 subtopics = 10 subtopics',
    course: 'Your Custom Course',
    subtopic: 'Your Custom Subtopic',
    topicCount: 5,
    educationLevel: 'Custom Level',
    language: 'English'
  },
  // Add more test cases...
];
```

### Adjust Concurrency Limit
Modify the `MAX_CONCURRENT` constant in `courseGenerationService.ts`:

```typescript
const MAX_CONCURRENT = 10; // Change this number
```

### Change Progress Update Frequency
The progress updates happen after each batch completes. To get more granular updates, reduce the batch size.

## 📝 Notes

- **Direct function testing** is faster and more reliable for benchmarking
- **HTTP API testing** includes network overhead and is more representative of real-world usage
- Speedup factors are estimated based on 5 seconds per subtopic for sequential processing
- Actual speeds may vary based on OpenAI API response times and network conditions
- The tests generate real content, so they will consume OpenAI API quota

## 🎓 Understanding the Results

### Good Performance
- Speedup factor ≥ 5x: Excellent
- Speedup factor 3-5x: Good
- Speedup factor < 3x: Needs investigation

### Time per Subtopic
- < 1 second: Excellent parallel performance
- 1-2 seconds: Good parallel performance
- > 2 seconds: May indicate bottlenecks

### Success Rate
- 100%: Perfect
- 90-99%: Acceptable (some subtopics failed)
- < 90%: Investigate failures (may indicate API issues)