# Parallel Subtopic Content Generation

## Overview
The course generation system now processes all subtopics in parallel instead of sequentially, resulting in 5-10x faster generation times.

## How It Works
1. **Flattening**: All subtopics from all topics are collected into a work array
2. **Concurrency Control**: Max 8 concurrent OpenAI API requests via semaphore
3. **Parallel Execution**: All subtopics processed simultaneously using Promise.allSettled
4. **Real-time Progress**: Progress updates fire as each subtopic completes
5. **Error Isolation**: Individual failures don't stop entire generation
6. **Partial Success**: Job succeeds if ≥80% of subtopics generated

## Performance
- **Before**: ~150 seconds for 30 subtopics (sequential)
- **After**: ~15-30 seconds for 30 subtopics (parallel)
- **Improvement**: 5-10x faster

## Configuration
- **Concurrency Limit**: 8 concurrent requests (adjustable in code)
- **Success Threshold**: 80% (can be modified in code)
- **Timeout**: 30 seconds per subtopic request

## Error Handling
- Individual subtopic failures are logged with detailed context
- Failed subtopics have empty theory content (fallback)
- Job fails if <80% of subtopics succeed
- Rate limiting handled via concurrency control

## Monitoring
Key metrics to track:
- Course generation duration
- Subtopic success rate
- API error rates
- Memory usage during generation
- Cost per course generation