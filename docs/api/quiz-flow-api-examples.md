# Quiz Flow API Examples

This document provides curl examples for each Quiz Flow endpoint, including request/response examples.

## Base URL

```
http://localhost:5000/api/v2
```

## Authentication

All endpoints require authentication via a frontend session token. Include the token in the Authorization header:

```bash
Authorization: Bearer <your-session-token>
```

---

## Endpoints

### 1. Get Next Step

Returns the recommended next learning step based on user progress and recent quiz performance.

**Endpoint:** `GET /quiz-flow/next-step`

**Description:** Analyzes user progress and recent quiz performance to determine the optimal next learning step for the user.

#### Request

```bash
curl -X GET http://localhost:5000/api/v2/quiz-flow/next-step \
  -H "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ1c2VyIjp7ImlkIjoiNjQ4YWIxMjM0NTY3ODkwYWJjZGVmIiwiZW1haWwiOiJ1c2VyQGV4YW1wbGUuY29tIiwibmFtZSI6IkpvaG4gRG9lIn0sImlhdCI6MTcwMDAwMDAwMCwiZXhwIjoxNzAwMDg2NDAwfQ.signature" \
  -H "Content-Type: application/json"
```

#### Response Examples

**New User (Assessment Recommended):**

```json
{
  "success": true,
  "step": {
    "type": "assessment",
    "message": "Welcome! Let's start with a quick assessment to personalize your learning path.",
    "metadata": {
      "isNewUser": true
    }
  }
}
```

**Continue Learning:**

```json
{
  "success": true,
  "step": {
    "type": "continue",
    "topic": "mathematics",
    "subtopic": "algebra",
    "message": "You're making good progress in mathematics. Keep going!",
    "metadata": {
      "currentTopic": "mathematics",
      "mastery": 0.65,
      "completedTopics": ["basics", "fundamentals"],
      "recentQuiz": {
        "accuracy": 75,
        "topic": "mathematics",
        "completedAt": "2024-06-24T10:30:00.000Z"
      }
    }
  }
}
```

**Review Recommended:**

```json
{
  "success": true,
  "step": {
    "type": "review",
    "topic": "physics",
    "subtopic": "mechanics",
    "message": "Let's review physics fundamentals to strengthen your understanding.",
    "metadata": {
      "currentTopic": "physics",
      "mastery": 0.35,
      "completedTopics": ["basics"],
      "recommendedReview": true,
      "recentQuiz": {
        "accuracy": 40,
        "topic": "physics",
        "completedAt": "2024-06-24T09:15:00.000Z"
      }
    }
  }
}
```

**Practice Recommended:**

```json
{
  "success": true,
  "step": {
    "type": "practice",
    "topic": "chemistry",
    "subtopic": "organic",
    "message": "Let's practice chemistry a bit more to build your confidence.",
    "metadata": {
      "currentTopic": "chemistry",
      "mastery": 0.55,
      "completedTopics": ["basics", "fundamentals"],
      "recommendedPractice": true,
      "recentQuiz": {
        "accuracy": 55,
        "topic": "chemistry",
        "completedAt": "2024-06-24T11:00:00.000Z"
      }
    }
  }
}
```

**Next Topic (Mastery Achieved):**

```json
{
  "success": true,
  "step": {
    "type": "next_topic",
    "topic": "biology",
    "subtopic": "genetics",
    "message": "Great job! You've mastered biology. Let's move on to advanced.",
    "metadata": {
      "currentTopic": "biology",
      "mastery": 0.85,
      "completedTopics": ["basics", "fundamentals", "intermediate"],
      "nextSubtopic": "advanced",
      "recentQuiz": {
        "accuracy": 92,
        "topic": "biology",
        "completedAt": "2024-06-24T12:00:00.000Z"
      }
    }
  }
}
```

#### Step Types

- `assessment` - New user assessment or no active topic
- `continue` - Continue with current topic (mastery >= 60%)
- `practice` - Practice current topic more (mastery >= 40%)
- `review` - Review fundamentals (mastery < 40%)
- `next_topic` - Move to next topic/subtopic (mastery >= 80%)

---

### 2. Complete Topic

Marks a topic/subtopic as completed and updates user progress, XP, and potentially triggers level up.

**Endpoint:** `POST /quiz-flow/complete`

**Description:** Records quiz completion, updates user progress, calculates XP rewards, and determines if user leveled up.

#### Request

```bash
curl -X POST http://localhost:5000/api/v2/quiz-flow/complete \
  -H "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ1c2VyIjp7ImlkIjoiNjQ4YWIxMjM0NTY3ODkwYWJjZGVmIiwiZW1haWwiOiJ1c2VyQGV4YW1wbGUuY29tIiwibmFtZSI6IkpvaG4gRG9lIn0sImlhdCI6MTcwMDAwMDAwMCwiZXhwIjoxNzAwMDg2NDAwfQ.signature" \
  -H "Content-Type: application/json" \
  -d '{
    "topic": "mathematics",
    "subtopic": "algebra",
    "quizScore": 8,
    "totalQuestions": 10,
    "accuracy": 80,
    "timeSpent": 1200,
    "difficulty": "medium"
  }'
```

#### Request Body Schema

```typescript
{
  topic: string;              // Required: Topic name
  subtopic: string;           // Required: Subtopic name
  quizScore: number;          // Required: Number of correct answers
  totalQuestions: number;     // Required: Total questions in quiz (min: 1)
  accuracy: number;           // Required: Accuracy percentage (0-100)
  timeSpent?: number;         // Optional: Time spent in seconds
  difficulty?: "easy" | "medium" | "hard"; // Optional: Quiz difficulty
}
```

#### Response Examples

**Successful Completion (No Level Up):**

```json
{
  "success": true,
  "progress": {
    "id": "progress-id",
    "userId": "648ab1234567890abcdef",
    "userEmail": "user@example.com",
    "currentXp": 150,
    "currentLevel": 2,
    "nextLevelThreshold": 150,
    "topicProgress": {
      "mathematics": {
        "completedTopics": ["basics", "algebra"],
        "currentTopic": "mathematics",
        "currentSubtopic": "fundamentals",
        "mastery": 0.75,
        "quizResults": ["quiz-1700000000000", "quiz-1700000120000"],
        "timeSpent": 2400
      }
    },
    "totalQuestionsAnswered": 25,
    "totalCorrectAnswers": 19,
    "overallAccuracy": 76,
    "lastActive": "2024-06-24T12:30:00.000Z",
    "coins": 0,
    "currentStreak": 0,
    "maxStreak": 0,
    "totalStudyTime": 2400,
    "totalQuizzesTaken": 2,
    "badges": []
  },
  "xpEarned": 62,
  "leveledUp": false,
  "nextStep": "fundamentals"
}
```

**Successful Completion with Level Up:**

```json
{
  "success": true,
  "progress": {
    "id": "progress-id",
    "userId": "648ab1234567890abcdef",
    "userEmail": "user@example.com",
    "currentXp": 225,
    "currentLevel": 3,
    "nextLevelThreshold": 225,
    "topicProgress": {
      "chemistry": {
        "completedTopics": ["basics", "organic"],
        "currentTopic": "chemistry",
        "currentSubtopic": "physical",
        "mastery": 0.9,
        "quizResults": ["quiz-1700000000000", "quiz-1700000150000"],
        "timeSpent": 2700
      }
    },
    "totalQuestionsAnswered": 30,
    "totalCorrectAnswers": 27,
    "overallAccuracy": 90,
    "lastActive": "2024-06-24T13:00:00.000Z",
    "coins": 0,
    "currentStreak": 0,
    "maxStreak": 0,
    "totalStudyTime": 2700,
    "totalQuizzesTaken": 3,
    "badges": []
  },
  "xpEarned": 125,
  "leveledUp": true,
  "newLevel": 3,
  "nextStep": "physical"
}
```

**New User First Completion:**

```json
{
  "success": true,
  "progress": {
    "id": "new-progress-id",
    "userId": "648ab1234567890abcdef",
    "userEmail": "user@example.com",
    "currentXp": 75,
    "currentLevel": 1,
    "nextLevelThreshold": 100,
    "topicProgress": {
      "physics": {
        "completedTopics": ["basics"],
        "currentTopic": "physics",
        "currentSubtopic": "fundamentals",
        "mastery": 0.75,
        "quizResults": ["quiz-1700000200000"],
        "timeSpent": 900
      }
    },
    "totalQuestionsAnswered": 10,
    "totalCorrectAnswers": 8,
    "overallAccuracy": 80,
    "lastActive": "2024-06-24T13:30:00.000Z",
    "coins": 0,
    "currentStreak": 0,
    "maxStreak": 0,
    "totalStudyTime": 900,
    "totalQuizzesTaken": 1,
    "badges": []
  },
  "xpEarned": 75,
  "leveledUp": false,
  "nextStep": "fundamentals"
}
```

**Perfect Score with Bonus:**

```json
{
  "success": true,
  "progress": {
    "id": "progress-id",
    "userId": "648ab1234567890abcdef",
    "userEmail": "user@example.com",
    "currentXp": 250,
    "currentLevel": 3,
    "nextLevelThreshold": 300,
    "topicProgress": {
      "biology": {
        "completedTopics": ["genetics", "cell-biology"],
        "currentTopic": "biology",
        "currentSubtopic": "evolution",
        "mastery": 0.95,
        "quizResults": ["quiz-1700000000000", "quiz-1700000250000"],
        "timeSpent": 2100
      }
    },
    "totalQuestionsAnswered": 40,
    "totalCorrectAnswers": 38,
    "overallAccuracy": 95,
    "lastActive": "2024-06-24T14:00:00.000Z",
    "coins": 0,
    "currentStreak": 0,
    "maxStreak": 0,
    "totalStudyTime": 2100,
    "totalQuizzesTaken": 4,
    "badges": []
  },
  "xpEarned": 145,
  "leveledUp": false,
  "nextStep": "evolution"
}
```

#### XP Calculation

XP is calculated based on:
- **Base XP:** `Math.round((accuracy / 100) * 50)`
- **Difficulty Multiplier:** Easy (1x), Medium (1.5x), Hard (2x)
- **Time Efficiency Bonus:** +20% if completed in less than 30 minutes
- **Perfect Score Bonus:** +25 XP for 100% accuracy

Example calculation for 80% accuracy, medium difficulty, 20 minutes:
- Base: 80% of 50 = 40 XP
- Difficulty: 40 × 1.5 = 60 XP
- Time bonus: 60 × 0.2 = 12 XP
- Total: 60 + 12 = 72 XP

#### Error Responses

**Validation Error:**

```json
{
  "error": "Validation failed",
  "details": [
    {
      "field": "subtopic",
      "message": "Subtopic is required"
    },
    {
      "field": "accuracy",
      "message": "Accuracy must be between 0 and 100"
    }
  ]
}
```

**Authentication Error:**

```json
{
  "error": "Unauthorized",
  "message": "Invalid or missing session token"
}
```

---

## Complete Workflow Example

Here's a complete example of using both endpoints in a learning flow:

### Step 1: Get Next Step

```bash
curl -X GET http://localhost:5000/api/v2/quiz-flow/next-step \
  -H "Authorization: Bearer YOUR_TOKEN" \
  -H "Content-Type: application/json"
```

**Response:**
```json
{
  "success": true,
  "step": {
    "type": "continue",
    "topic": "mathematics",
    "subtopic": "algebra",
    "message": "You're making good progress in mathematics. Keep going!",
    "metadata": {
      "mastery": 0.65,
      "completedTopics": ["basics"]
    }
  }
}
```

### Step 2: User completes quiz, submit results

```bash
curl -X POST http://localhost:5000/api/v2/quiz-flow/complete \
  -H "Authorization: Bearer YOUR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "topic": "mathematics",
    "subtopic": "algebra",
    "quizScore": 9,
    "totalQuestions": 10,
    "accuracy": 90,
    "timeSpent": 1080,
    "difficulty": "medium"
  }'
```

**Response:**
```json
{
  "success": true,
  "progress": {
    "currentXp": 200,
    "currentLevel": 2,
    "topicProgress": {
      "mathematics": {
        "completedTopics": ["basics", "algebra"],
        "mastery": 0.8,
        "currentSubtopic": "fundamentals"
      }
    }
  },
  "xpEarned": 83,
  "leveledUp": false,
  "nextStep": "fundamentals"
}
```

### Step 3: Get next step again

```bash
curl -X GET http://localhost:5000/api/v2/quiz-flow/next-step \
  -H "Authorization: Bearer YOUR_TOKEN" \
  -H "Content-Type: application/json"
```

**Response:**
```json
{
  "success": true,
  "step": {
    "type": "next_topic",
    "topic": "mathematics",
    "subtopic": "fundamentals",
    "message": "Great job! You've mastered mathematics. Let's move on to fundamentals.",
    "metadata": {
      "mastery": 0.8,
      "completedTopics": ["basics", "algebra"],
      "nextSubtopic": "fundamentals"
    }
  }
}
```

---

## Testing with Different Scenarios

### High Performance (Hard Difficulty)

```bash
curl -X POST http://localhost:5000/api/v2/quiz-flow/complete \
  -H "Authorization: Bearer YOUR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "topic": "physics",
    "subtopic": "quantum-mechanics",
    "quizScore": 10,
    "totalQuestions": 10,
    "accuracy": 100,
    "timeSpent": 900,
    "difficulty": "hard"
  }'
```

**Expected:** High XP reward (125+), possible level up

### Low Performance (Easy Difficulty)

```bash
curl -X POST http://localhost:5000/api/v2/quiz-flow/complete \
  -H "Authorization: Bearer YOUR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "topic": "chemistry",
    "subtopic": "basics",
    "quizScore": 5,
    "totalQuestions": 10,
    "accuracy": 50,
    "timeSpent": 2400,
    "difficulty": "easy"
  }'
```

**Expected:** Lower XP reward (25-35), next step will recommend review

### Slow Completion (No Time Bonus)

```bash
curl -X POST http://localhost:5000/api/v2/quiz-flow/complete \
  -H "Authorization: Bearer YOUR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "topic": "biology",
    "subtopic": "genetics",
    "quizScore": 8,
    "totalQuestions": 10,
    "accuracy": 80,
    "timeSpent": 3600,
    "difficulty": "medium"
  }'
```

**Expected:** No time efficiency bonus (took more than 30 minutes)

---

## Common Error Scenarios

### Missing Required Fields

```bash
curl -X POST http://localhost:5000/api/v2/quiz-flow/complete \
  -H "Authorization: Bearer YOUR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "topic": "mathematics"
  }'
```

**Response:**
```json
{
  "error": "Validation failed",
  "details": [
    {"field": "subtopic", "message": "Subtopic is required"},
    {"field": "quizScore", "message": "Quiz score is required"},
    {"field": "totalQuestions", "message": "Total questions is required"},
    {"field": "accuracy", "message": "Accuracy is required"}
  ]
}
```

### Invalid Accuracy Range

```bash
curl -X POST http://localhost:5000/api/v2/quiz-flow/complete \
  -H "Authorization: Bearer YOUR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "topic": "mathematics",
    "subtopic": "algebra",
    "quizScore": 8,
    "totalQuestions": 10,
    "accuracy": 150
  }'
```

**Response:**
```json
{
  "error": "Validation failed",
  "details": [
    {"field": "accuracy", "message": "Accuracy must be between 0 and 100"}
  ]
}
```

### Invalid Difficulty

```bash
curl -X POST http://localhost:5000/api/v2/quiz-flow/complete \
  -H "Authorization: Bearer YOUR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "topic": "physics",
    "subtopic": "mechanics",
    "quizScore": 7,
    "totalQuestions": 10,
    "accuracy": 70,
    "difficulty": "expert"
  }'
```

**Response:**
```json
{
  "error": "Validation failed",
  "details": [
    {"field": "difficulty", "message": "Difficulty must be one of: easy, medium, hard"}
  ]
}
```

---

## Notes

- All endpoints require a valid frontend session token
- XP rewards are calculated server-side based on performance metrics
- Level thresholds increase by 50% each level (100 → 150 → 225 → 337.5...)
- Topic mastery is calculated incrementally: `currentMastery + (accuracy / 100) * 0.2`
- Time spent is optional but recommended for accurate XP calculation
- The `nextStep` field in the response indicates the recommended next subtopic
- User progress is updated automatically and can be retrieved via the next-step endpoint

---

## Related Documentation

- [Quiz Flow Implementation Summary](../implementation-summary/quiz-flow-implementation-summary.md)
- [Quiz Flow Migration Guide](../migrations/quiz-flow-migration.md)
- [Quiz Flow Deployment Checklist](../deployments/quiz-flow-deployment-checklist.md)
