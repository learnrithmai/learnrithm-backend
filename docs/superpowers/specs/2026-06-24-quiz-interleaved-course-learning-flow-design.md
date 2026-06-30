# Quiz-Interleaved Course Learning Flow - Design Specification

**Date**: 2026-06-24
**Author**: Claude (with user input)
**Status**: Revised Specification (First Review Complete)
**Version**: 1.1

## Overview

This specification defines a quiz-interleaved learning flow where users are quizzed after each topic completion, with a comprehensive final quiz covering all course topics. The system provides spaced repetition and knowledge reinforcement while maintaining a smooth, predictable user experience.

## Problem Statement

Currently, the learning flow lacks systematic knowledge testing and reinforcement. Users need:

1. **Immediate feedback** on their understanding after each topic
2. **Spaced repetition** to reinforce learning
3. **Comprehensive assessment** at course completion
4. **Gamification** through quiz points and progress tracking

## Solution Architecture

### Core Learning Flow

```
Topic 1 → [Next] → Quiz(Topic 1) → [Continue] → Topic 2 → [Next] → Quiz(Topic 2) → [Continue] → Topic 3 → [Next] → Quiz(Topic 3) → [Continue] → ... → Final Topic → [Next] → Final Quiz → Course Complete
```

### Key Design Principles

1. **No special cases** - Every topic (including first) gets a quiz
2. **Predictable flow** - Users always know what comes next
3. **Topic-specific quizzes** - 5 questions per topic
4. **Comprehensive final** - 5 questions per topic at course end
5. **Smooth navigation** - Clear buttons and actions at each step

## Database Schema Changes

### Modified Course Model

**IMPORTANT**: In this schema, `Course` represents individual **topics** within a course. Topics with the same `courseIdentifier` form a complete course. The `courseId` field refers to a parent container if needed for course-level metadata.

```prisma
model Course {
  // ... existing fields ...

  // NEW FIELDS
  isFinalTopic      Boolean  @default(false)  // Marks the last topic in course
  topicOrder        Int?                    // Order within course (1, 2, 3, etc.)
  previousTopicId   String?                 // Reference to previous topic (nullable)
  nextTopicId       String?                 // Reference to next topic (nullable)
  parentCourseId    String?                 // Parent course identifier for course-level metadata
}
```

### New Model: TopicProgress

```prisma
model TopicProgress {
  id                String   @id @default(auto()) @map("_id") @db.ObjectId
  userId            String   @db.ObjectId
  userEmail         String
  courseIdentifier  String   // Links to Course.courseIdentifier
  lastCompletedTopic String?                 // Last topic user finished (nullable String)
  currentTopic      String?                 // Topic user is currently on (nullable String)
  quizPending       Boolean  @default(false) // Whether user has pending quiz
  quizRequired     Boolean  @default(true)  // Quiz completion required for progress
  createdAt         DateTime @db.Date
  updatedAt         DateTime @db.Date

  @@unique([userId, courseIdentifier])
}
```

### Modified QuizResult Model

```prisma
model QuizResult {
  // ... existing fields ...

  // NEW FIELDS
  quizType          String   // "topic" or "comprehensive"
  topicsCovered     String   // JSON array of topic IDs covered
  topicOrder        Int?     // Order in learning sequence
}
```

## API Endpoints

### 1. GET /api/v2/topic/:id/next-step

**Purpose**: Determines what should happen when user clicks "Next" button after completing a topic

**Parameters**:
- `:id` - Topic ID (not course ID)

**Response**:
```json
{
  "action": "quiz" | "next_topic" | "final_quiz",
  "message": string,
  "targetUrl": string,
  "targetTopicId": string | null,
  "quizConfig": {
    "quizType": "topic" | "comprehensive",
    "topicId": string | null,
    "topicsCovered": string[]
  },
  "navigation": {
    "canGoBack": boolean,
    "backTopicId": string | null,
    "canSkipQuiz": boolean
  }
}
```

**Logic**:
- If current topic is final → Return `action: "final_quiz"`
- Otherwise → Return `action: "quiz"` with quiz on current topic
- Always include navigation context for back button behavior

### 2. POST /api/v2/topic/:id/complete

**Purpose**: Mark current topic as completed and update progress

**Parameters**:
- `:id` - Topic ID (not course ID)

**Response**:
```json
{
  "success": true,
  "nextAction": "quiz" | "next_topic" | "final_quiz",
  "nextStep": { /* same structure as GET /next-step */ },
  "updatedProgress": {
    "lastCompletedTopic": string,
    "currentTopic": string,
    "quizPending": boolean
  }
}
```

### 3. POST /api/v2/quiz/generate (Enhanced)

**Purpose**: Generate quiz questions based on quiz type

**Request Validation Rules**:
- If `quizType` is `"topic"`: `topicId` is required, `topicsCovered` must be empty or omitted
- If `quizType` is `"comprehensive"`: `topicId` must be null, `topicsCovered` must contain all topic IDs in course
- `quizType` is required and must be either `"topic"` or `"comprehensive"`

**Request**:
```json
{
  "quizType": "topic" | "comprehensive",
  "topicId": string | null,
  "topicsCovered": string[]
}
```

**Response**:
```json
{
  "success": true,
  "quizId": string,
  "questions": [
    {
      "question": string,
      "options": string[],
      "correctAnswer": string,
      "explanation": string
    }
  ],
  "quizType": "topic" | "comprehensive",
  "totalQuestions": number,
  "estimatedTimeMinutes": number
}
```

**Error Response** (Validation Failed):
```json
{
  "success": false,
  "error": "validation_error",
  "message": "If quizType is 'topic', topicId is required and topicsCovered must be empty"
}
```

### 4. GET /api/v2/course/:identifier/topics (New)

**Purpose**: Get all topics in a course in proper order

**Parameters**:
- `:identifier` - Course identifier (e.g., "learnrithm-python-basics")

**Response**:
```json
{
  "topics": [
    {
      "id": string,
      "title": string,
      "topicOrder": number,
      "isFinalTopic": boolean
    }
  ],
  "userProgress": {
    "lastCompletedTopic": string | null,
    "currentTopic": string | null,
    "quizPending": boolean,
    "quizRequired": boolean
  }
}
```

### 5. GET /api/v2/user/course/:courseId/quiz-results (New)

**Purpose**: Retrieve all quiz results for a course, differentiated by quiz type

**Parameters**:
- `:courseId` - Course identifier

**Response**:
```json
{
  "topicQuizResults": [
    {
      "quizId": string,
      "topicId": string,
      "topicTitle": string,
      "score": number,
      "totalQuestions": number,
      "completedAt": string,
      "quizType": "topic"
    }
  ],
  "comprehensiveQuizResults": [
    {
      "quizId": string,
      "score": number,
      "totalQuestions": number,
      "topicsCovered": string[],
      "completedAt": string,
      "quizType": "comprehensive"
    }
  ],
  "summary": {
    "totalQuizzesTaken": number,
    "averageScore": number,
    "bestScore": number,
    "completionRate": number
  }
}
```

## Core Logic Implementation

### Smart Next Button Decision Tree

```typescript
function determineNextAction(currentTopic, userProgress) {
  // Validate inputs
  if (!currentTopic) {
    throw new Error("Current topic is required for next action determination");
  }

  if (!userProgress) {
    // Auto-create progress if missing
    userProgress = createInitialProgress(currentTopic);
  }

  // Check if this is the final topic
  if (currentTopic.isFinalTopic) {
    return {
      action: "final_quiz",
      message: "Take comprehensive course quiz",
      targetUrl: `/quiz/comprehensive?courseId=${currentTopic.parentCourseId}`,
      targetTopicId: null,
      quizConfig: {
        quizType: "comprehensive",
        topicId: null,
        topicsCovered: getAllTopicsInCourse(currentTopic.parentCourseId)
      },
      navigation: {
        canGoBack: true,
        backTopicId: userProgress.lastCompletedTopic,
        canSkipQuiz: !userProgress.quizRequired
      }
    };
  }

  // All topics get a quiz on themselves
  return {
    action: "quiz",
    message: `Test your knowledge of ${currentTopic.title}`,
    targetUrl: `/quiz/topic?topicId=${currentTopic.id}`,
    targetTopicId: currentTopic.nextTopicId,
    quizConfig: {
      quizType: "topic",
      topicId: currentTopic.id,
      topicsCovered: []
    },
    navigation: {
      canGoBack: true,
      backTopicId: currentTopic.previousTopicId,
      canSkipQuiz: !userProgress.quizRequired
    }
  };
}

function createInitialProgress(topic) {
  return {
    userId: null, // Will be set by middleware
    courseIdentifier: topic.parentCourseId,
    currentTopic: topic.id,
    lastCompletedTopic: null,
    quizPending: true,
    quizRequired: true
  };
}
```

### Topic Completion Flow

```typescript
async function handleTopicCompletion(topicId, userId) {
  // 1. Fetch the current topic
  const currentTopic = await prisma.course.findUnique({
    where: { id: topicId }
  });

  if (!currentTopic) {
    throw new Error(`Topic with ID ${topicId} not found`);
  }

  // 2. Get or create user progress
  let userProgress = await prisma.topicProgress.findUnique({
    where: {
      userId_courseIdentifier: {
        userId,
        courseIdentifier: currentTopic.parentCourseId || currentTopic.courseIdentifier
      }
    }
  });

  if (!userProgress) {
    // Auto-create progress if missing
    userProgress = await prisma.topicProgress.create({
      data: {
        userId,
        userEmail: '', // Set by middleware
        courseIdentifier: currentTopic.parentCourseId || currentTopic.courseIdentifier,
        currentTopic: topicId,
        lastCompletedTopic: null,
        quizPending: true,
        quizRequired: true
      }
    });
  }

  // 3. Mark topic as completed
  await updateTopicProgress(topicId, userId);

  // 4. Update user's last completed topic
  await updateUserProgress(userId, {
    lastCompletedTopic: topicId,
    currentTopic: currentTopic.nextTopicId,
    quizPending: true
  });

  // 5. Determine next action with the updated progress
  const nextStep = await determineNextAction(currentTopic, userProgress);

  return nextStep;
}
```

### Quiz Generation Logic

**Topic Quiz**:
- Input: Single topic ID and content
- Output: 5 questions on that specific topic
- Focus: Key concepts from just-completed topic
- Timeout: 30 seconds maximum

**Comprehensive Quiz**:
- Input: Array of all topic IDs and their content
- Output: Capped at 25 questions maximum (5 topics × 5 questions)
- Sampling strategy for courses with 6+ topics:
  - First 3 topics (foundational concepts)
  - Last 2 topics (recent learning)
  - Random selection from middle topics if needed
- Timeout: 60 seconds maximum
- Example: 5 topics = 25 questions total
- Example: 10 topics = 25 questions (sampled from all topics)

## Frontend Integration

### Enhanced Next Button Component

```typescript
function NextButton({ currentTopic, courseId }) {
  const [isLoading, setIsLoading] = useState(false);
  const [nextStep, setNextStep] = useState(null);
  const navigation = useNavigation();
  const [showQuizModal, setShowQuizModal] = useState(false);

  const handleNext = async () => {
    setIsLoading(true);
    try {
      const response = await fetch(`/api/v2/topic/${currentTopic.id}/next-step`);
      const data = await response.json();
      setNextStep(data);

      // Handle navigation based on action
      if (data.action === "quiz" || data.action === "final_quiz") {
        // Show quiz modal instead of navigating
        setShowQuizModal(true);
      } else if (data.action === "next_topic" && data.targetTopicId) {
        // Navigate to next topic
        navigation.push('TopicScreen', { topicId: data.targetTopicId });
      }
    } catch (error) {
      console.error('Failed to determine next step:', error);
      // Show error to user
      Alert.alert('Error', 'Unable to determine next step. Please try again.');
    } finally {
      setIsLoading(false);
    }
  };

  const handleQuizClose = () => {
    // X icon clicked - DO NOT navigate to quiz dashboard
    // Stay in the learning flow, return to current topic
    setShowQuizModal(false);
  };

  const handleQuizComplete = (results) => {
    // Quiz completed - navigate to next step
    setShowQuizModal(false);
    if (nextStep?.targetTopicId) {
      navigation.push('TopicScreen', { topicId: nextStep.targetTopicId });
    } else if (nextStep?.action === "final_quiz") {
      // Course complete - navigate to completion screen
      navigation.replace('CourseCompletionScreen', { courseId });
    }
  };

  const handleGoBack = async () => {
    if (nextStep?.navigation?.canGoBack && nextStep.navigation.backTopicId) {
      navigation.push('TopicScreen', { topicId: nextStep.navigation.backTopicId });
    }
  };

  return (
    <View>
      <View style={{ flexDirection: 'row', alignItems: 'center' }}>
        {/* Back button - only show if canGoBack */}
        {nextStep?.navigation?.canGoBack && (
          <Button
            onPress={handleGoBack}
            disabled={isLoading}
            title="← Back"
            style={{ marginRight: 10 }}
          />
        )}

        {/* Next/Quiz button */}
        <Button
          onPress={handleNext}
          disabled={isLoading}
          title={nextStep?.message || "Continue"}
        >
          {isLoading ? "Loading..." :
           nextStep?.action === "quiz" ? "Take Quiz" :
           nextStep?.action === "final_quiz" ? "Take Final Quiz" :
           "Next Topic"}
        </Button>
      </View>

      {/* Quiz modal */}
      <QuizModal
        visible={showQuizModal}
        quizConfig={nextStep?.quizConfig}
        onClose={handleQuizClose}
        onComplete={handleQuizComplete}
        canSkip={nextStep?.navigation?.canSkipQuiz}
      />
    </View>
  );
}
```

### Progress Indicator

```typescript
function CourseProgress({ courseIdentifier, currentTopic }) {
  const [topics, setTopics] = useState([]);
  const [userProgress, setUserProgress] = useState(null);

  useEffect(() => {
    fetch(`/api/v2/course/${courseIdentifier}/topics`)
      .then(res => res.json())
      .then(data => {
        setTopics(data.topics);
        setUserProgress(data.userProgress);
      });
  }, [courseIdentifier]);

  const getCurrentTopicIndex = () => {
    if (!currentTopic || !topics.length) return -1;
    return topics.findIndex(t => t.id === currentTopic.id);
  };

  const currentIndex = getCurrentTopicIndex();

  return (
    <View>
      {topics.map((topic, index) => {
        // Determine topic status
        const isCompleted = index < currentIndex;
        const isCurrent = topic.id === currentTopic?.id;
        const isPending = index > currentIndex;

        return (
          <ProgressDot
            key={topic.id}
            completed={isCompleted}
            current={isCurrent}
            pending={isPending}
            isFinal={topic.isFinalTopic}
            hasQuiz={userProgress?.quizPending && isCurrent}
            onPress={() => handleTopicPress(topic, isCompleted, isCurrent)}
          />
        );
      })}
    </View>
  );
}

// Handle topic press for navigation
const handleTopicPress = (topic, isCompleted, isCurrent) => {
  if (isCompleted || isCurrent) {
    // Allow navigation to completed or current topics
    navigation.push('TopicScreen', { topicId: topic.id });
  } else {
    // Show toast: "Complete previous topics first"
    Toast.show({ text: "Complete previous topics first", type: "warning" });
  }
};
```

## Error Handling

### Critical Errors (Stop User Flow)

- Course structure errors (no topics, no final topic)
- Navigation failures (can't find next topic)
- Database corruption
- Quiz generation complete failure (no questions generated)

### Warnings with Fallbacks

- Quiz generation timeout → Allow skip quiz (if permitted), continue to next topic
- Missing final topic flag → Auto-detect using last topic in sequence
- Progress sync failures → Allow continuation, log error for manual review
- Missing TopicProgress record → Auto-create on first course access with currentTopic set to first topic
- Quiz generation partial failure → Use available questions, warn user about reduced quiz size

### Error Recovery Strategy

1. **Auto-recover**: Reset corrupted progress, detect final topic automatically, create missing TopicProgress records
2. **User notification**: Clear error messages with actionable suggestions
3. **Logging**: ERROR for critical issues, WARN for fallbacks
4. **Graceful degradation**: Allow users to continue when non-critical errors occur
5. **State recovery**: If app crashes during quiz completion, recover user's position on next app launch

### Quiz Completion Requirements

**Mandatory Quiz Policy**:
- By default, quiz completion is **required** for progress (`quizRequired: true`)
- Users cannot skip quizzes to advance to next topic
- Only exception: System-level failures (quiz generation timeout, API errors)
- Admin option: Course creators can mark courses as `quizOptional: true` during creation

**Quiz Bypass Prevention**:
- Frontend validation: Hide "Next Topic" button until quiz is completed
- Backend validation: Check quiz completion before allowing topic completion API call
- Progress tracking: Store `quizPending: true` and only clear to `false` after quiz submission

### Offline Handling

**Network Requirements**:
- Topic completion requires network connectivity (synchronous API call)
- Quiz submission requires network connectivity
- If offline: Show error message "Check your internet connection and try again"
- No offline queue for topic completion or quiz submission (simplifies implementation)

**Offline Recovery**:
- If app crashes during online operation: Progress is recovered from database on next launch
- If app goes offline during quiz: User can resume quiz when connection restored
- No offline mode for learning flow (requires online connection)

### User State Transitions

**Crash Recovery**:
- If app crashes during quiz: User can resume quiz from beginning on next app launch
- Quiz results are only saved on successful submission
- Topic progress is saved immediately, before quiz generation
- If crash happens between topic completion and quiz submission: User retakes quiz (acceptable)

**Progress Recovery on App Launch**:
- Fetch user's TopicProgress for all active courses
- If `quizPending: true`: Show "Resume Quiz" button
- If `currentTopic` is set but not `lastCompletedTopic`: User is in middle of topic
- If progress seems corrupted (e.g., currentTopic ahead of lastCompletedTopic by >1): Reset to lastCompletedTopic

## Testing Strategy

### Unit Tests

- Topic progress logic (first topic, middle topics, final topic)
- Quiz generation (topic quizzes vs comprehensive)
- Error handling (timeouts, missing data)
- Quiz validation rules (topicId required for topic quizzes, topicsCovered for comprehensive)
- Navigation context generation (canGoBack, backTopicId, canSkipQuiz)

### Integration Tests

- End-to-end learning flow with 3+ topics
- Quiz interleaving pattern verification
- Comprehensive quiz generation
- Quiz completion requirement enforcement
- Quiz bypass prevention attempts

### API Endpoint Tests

- GET /topic/:id/next-step returns correct actions with navigation context
- POST /topic/:id/complete updates progress correctly and creates TopicProgress if missing
- Quiz generation with different configurations (topic vs comprehensive)
- Quiz generation validation rules (invalid requests return proper error responses)
- GET /user/course/:courseId/quiz-results returns differentiated quiz results

### Edge Cases

- Courses with only 2 topics (minimum valid course)
- Courses with 10+ topics (comprehensive quiz limits and sampling strategy)
- Network interruptions during quiz generation
- Corrupted or missing user progress data (auto-recovery behavior)
- User skips quiz and tries to continue to next topic (should be blocked)
- User clicks X icon in quiz modal (should return to current topic, not quiz dashboard)
- User goes back from quiz page to previous topic (navigation should work)
- Quiz generation timeout (should allow skip with warning)
- App crashes during quiz completion (progress recovery on next launch)
- Missing final topic flag (auto-detection from topic sequence)

### User State Transition Tests

- User completes quiz, app crashes before progress save → Progress lost (acceptable)
- User completes quiz, progress saves, app crashes → User advances to next topic on relaunch
- App crashes during quiz generation → User retakes quiz on relaunch
- User goes offline during quiz → Error message, no queue, resume when online
- QuizResult records without new fields (migration handling)

### Performance Tests

- Comprehensive quiz generation < 60 seconds
- Topic quiz generation < 30 seconds
- Topic list loading < 2 seconds
- Next-step API response < 500ms
- Quiz results API response < 1 second
- Concurrent user handling: <5 second increase under 100 concurrent quiz generation requests

## Implementation Phases

### Phase 1: Database Schema Migration
- Add new fields to Course model
- Create TopicProgress model
- Update QuizResult model
- One-time migration for existing courses

### Phase 2: Core API Endpoints
- GET /next-step endpoint
- POST /complete-topic endpoint
- Enhanced quiz generation
- GET /topics endpoint

### Phase 3: Logic Implementation
- Smart next-step decision logic
- Topic progress tracking
- Quiz type differentiation

### Phase 4: Frontend Integration
- Enhanced Next button
- Progress indicators
- Quiz flow components
- Navigation state management

### Phase 5: Testing & Validation
- Unit tests for core logic
- Integration tests for flow
- Manual user journey testing
- Performance validation

## Migration Strategy

### One-Time Course Data Migration

**IMPORTANT**: This migration assumes topics are ordered by creation date. Admin should verify topic order after migration.

```typescript
async function migrateCoursesToTopicOrder() {
  const allCourses = await prisma.course.findMany({
    where: {
      courseIdentifier: { not: null }
    }
  });

  // Group by courseIdentifier
  const coursesByIdentifier = groupBy(allCourses, 'courseIdentifier');

  for (const [identifier, courses] of Object.entries(coursesByIdentifier)) {
    // Sort by creation date (assumes chronological = intended order)
    const sortedCourses = courses.sort((a, b) =>
      new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
    );

    // Assign topicOrder and detect final topic
    for (let i = 0; i < sortedCourses.length; i++) {
      const course = sortedCourses[i];
      const isFinal = (i === sortedCourses.length - 1);

      await prisma.course.update({
        where: { id: course.id },
        data: {
          topicOrder: i + 1,
          isFinalTopic: isFinal,
          previousTopicId: i > 0 ? sortedCourses[i - 1].id : null,
          nextTopicId: i < sortedCourses.length - 1 ? sortedCourses[i + 1].id : null,
          parentCourseId: course.courseIdentifier // Set parentCourseId for all topics
        }
      });
    }
  }
}
```

### QuizResult Data Migration

```typescript
async function migrateQuizResults() {
  const existingQuizResults = await prisma.quizResult.findMany({
    where: {
      quizType: null // Find records without new fields
    }
  });

  for (const quizResult of existingQuizResults) {
    // Determine quiz type based on associated course
    const associatedCourse = await prisma.course.findUnique({
      where: { id: quizResult.courseId }
    });

    await prisma.quizResult.update({
      where: { id: quizResult.id },
      data: {
        quizType: 'topic', // Default to topic quiz for existing records
        topicsCovered: JSON.stringify([quizResult.courseId]), // Single topic
        topicOrder: associatedCourse?.topicOrder || 1
      }
    });
  }
}
```

### Rollback Strategy

**Pre-Migration Backup**:
```typescript
// Backup collections before migration
async function createMigrationBackup() {
  // Export Course collection
  const coursesBackup = await prisma.course.findMany();
  await writeToBackupFile('courses_backup.json', coursesBackup);

  // Export QuizResult collection
  const quizResultsBackup = await prisma.quizResult.findMany();
  await writeToBackupFile('quiz_results_backup.json', quizResultsBackup);

  console.log('Backup created successfully');
}
```

**Rollback Script**:
```typescript
async function rollbackMigration() {
  // Remove new fields from Course model (set to null)
  await prisma.course.updateMany({
    data: {
      isFinalTopic: null,
      topicOrder: null,
      previousTopicId: null,
      nextTopicId: null,
      parentCourseId: null
    }
  });

  // Remove new fields from QuizResult model
  await prisma.quizResult.updateMany({
    data: {
      quizType: null,
      topicsCovered: null,
      topicOrder: null
    }
  });

  // Drop TopicProgress table
  await prisma.topicProgress.deleteMany({});

  console.log('Rollback completed');
}
```

**Migration Safety Steps**:
1. Create backup before running migration
2. Test migration on development data first
3. Run migration in staging environment
4. Monitor production migration with logging
5. Provide admin endpoint to re-run migration if needed
6. Keep rollback script available for emergency rollback

## Success Criteria

### Functional Requirements

- ✅ Users experience quiz after each topic completion
- ✅ Final topic triggers comprehensive quiz covering all topics
- ✅ Quiz flow works for courses with 2+ topics
- ✅ Progress tracking survives app restarts
- ✅ Navigation buttons correctly identify next action
- ✅ Quiz completion is required for topic advancement (unless system failure)
- ✅ Users cannot bypass quizzes to advance (backend validation)
- ✅ X icon in quiz modal returns to current topic, not quiz dashboard
- ✅ Users can navigate back to previous topics from quiz page
- ✅ Quiz generation validates request parameters (topicId for topic quizzes, topicsCovered for comprehensive)
- ✅ Missing TopicProgress records are auto-created on first course access
- ✅ Quiz results are retrievable via API with type differentiation
- ✅ Comprehensive quiz caps at 25 questions for courses with 6+ topics

### Non-Functional Requirements

- ✅ Quiz generation completes within 30 seconds for topic quizzes
- ✅ Comprehensive quiz generation completes within 60 seconds
- ✅ API responses return within 500ms for next-step logic
- ✅ Course migration completes without data loss
- ✅ Quiz generation handles concurrent requests without performance degradation (<5 second increase under 100 concurrent users)
- ✅ Quiz results API responds within 1 second

### User Experience

- ✅ Clear, predictable "Next" button behavior
- ✅ Smooth transitions between content and quizzes
- ✅ Progress indicators show current position in course
- ✅ Error messages are actionable and user-friendly
- ✅ No confusion about what comes next in the learning flow

## Future Enhancements (Out of Scope)

- Adaptive quiz difficulty based on performance
- Spaced repetition system for previously missed concepts
- Course completion certificates with quiz scores
- Social sharing of quiz achievements
- Comparative analytics on topic-by-topic performance

## Appendix

### Key Design Decisions

1. **No First Topic Exception**: Every topic gets a quiz, including the first one
   - Rationale: Consistent flow, no special cases to remember

2. **5 Questions Per Topic**: Fixed size for all quizzes
   - Rationale: Consistent user experience, predictable completion time

3. **Comprehensive Quiz = 15 Points**: Higher reward for completing entire course
   - Rationale: Incentivizes course completion, acknowledges greater effort

4. **TopicProgress Model**: Separate tracking from Course model
   - Rationale: Cleaner separation of concerns, easier progress management

5. **No XP Storage in Backend**: Points handled by separate XP system
   - Rationale: Keeps quiz system focused, allows flexibility in gamification

### Technical Debt Considerations

- Course creation process needs to mark final topic and set proper topicOrder
- Existing courses need one-time migration (topic order may not match intended learning sequence)
- Quiz generation needs optimization for large courses (comprehensive quiz sampling)
- Frontend state management for complex flow navigation (quiz modal, navigation context)
- Consider implementing offline queue for topic completion in future iteration
- Consider adding retry mechanism for failed quiz generation
- Comprehensive quiz question sampling strategy may need refinement based on user feedback

---

**End of Specification**
