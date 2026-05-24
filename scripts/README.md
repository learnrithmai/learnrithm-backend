# Backend Scripts

This directory contains utility scripts for debugging and testing the Learnrithm backend.

## Available Scripts

### Apple OAuth Debug Script

**File:** `debug-apple-oauth.js`

**Purpose:** Debug Apple Sign In OAuth integration issues

**Usage:**
```bash
# Make sure the backend server is running
npm run dev

# In another terminal, run the debug script
node scripts/debug-apple-oauth.js
```

**What it tests:**
1. Apple OAuth health check endpoint
2. Configuration validation
3. Client secret generation
4. Error handling with invalid codes
5. Request validation

**Expected Output:**
```
🍎 Apple OAuth Debugging Script
================================

Test 1: Apple OAuth Health Check
-------------------------------
✅ Health check passed!
Status: configured

Configuration:
- Client ID: ✅ Present
- Redirect URI: ✅ Present
- Team ID: ✅ Present
- Key ID: ✅ Present

Client Secret Generation: success
```

## Environment Setup

Make sure your `.env.development.local` file contains:

```bash
# Apple OAuth Configuration
APPLE_CLIENT_ID=com.yourcompany.app
APPLE_REDIRECT_URI=http://localhost:5002/api/v2/oauth/apple/callback
APPLE_TEAM_ID=ABC123XYZ
APPLE_KEY_ID=XYZ789ABC
APPLE_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----
MIGTAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBHkwdwIBAQQg...
-----END PRIVATE KEY-----"
```

## Troubleshooting

### Script fails to connect
- Ensure backend server is running: `npm run dev`
- Check the port configuration (default: 5002)
- Verify no firewall issues

### Health check fails
- Check environment variables are set
- Verify Apple Developer credentials
- See [APPLE_OAUTH_DEBUG.md](../docs/APPLE_OAUTH_DEBUG.md) for detailed guide

## Adding New Scripts

1. Create script file in this directory
2. Add shebang: `#!/usr/bin/env node`
3. Make executable: `chmod +x scripts/your-script.js`
4. Update this README with usage instructions
5. Test thoroughly before committing

## Security Notes

- Never commit scripts with real credentials or API keys
- Use environment variables for sensitive data
- Remove debug scripts before production deployment
- Keep scripts simple and focused on single purpose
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