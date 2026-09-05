/**
 * AppsFlyer Engagement Events Service
 *
 * Sends non-revenue engagement events to AppsFlyer for better attribution and analytics.
 * Complements revenue tracking with user journey and feature adoption events.
 *
 * Events sent:
 * - course_created, course_completed
 * - quiz_completed, quiz_created
 * - ai_chat_started, ai_chat_completed
 * - certificate_issued
 * - achievement_unlocked
 * - lesson_completed
 */

interface AppsFlyerEngagementEvent {
  userId: string;
  eventType: string;
  eventValue: Record<string, any>;
}

interface AppsFlyerResponse {
  success: boolean;
  error?: string;
}

/**
 * Send engagement event to AppsFlyer Web S2S API v2.0
 *
 * @param event - Engagement event data to send to AppsFlyer
 * @returns Promise with success status
 */
export async function sendAppsFlyerEngagementEvent(
  event: AppsFlyerEngagementEvent
): Promise<AppsFlyerResponse> {
  try {
    const { userId, eventType, eventValue } = event;

    // Validate AppsFlyer API credentials
    const apiToken = process.env.APPSFLYER_API_TOKEN;
    const appId = process.env.APPSFLYER_APP_ID;

    if (!apiToken || !appId) {
      console.warn('[AppsFlyer Engagement] Missing credentials - skipping event send');
      return { success: false, error: 'Missing AppsFlyer credentials' };
    }

    // Build AppsFlyer Web S2S API v2.0 payload
    const afPayload = {
      event_name: eventType,
      timestamp: Date.now(),
      user_id: {
        customer_user_id: userId,
        appsflyer_id: `backend_engagement_${userId}_${Date.now()}`, // Required for web S2S
      },
      event_value: eventValue,
      event_custom_data: {
        source: 'backend_engagement_tracking',
        user_id: userId,
      },
    };

    console.log(`[AppsFlyer Engagement] Sending ${eventType}:`, JSON.stringify(afPayload, null, 2));

    // Send to AppsFlyer Web S2S API v2.0
    const response = await fetch(`https://events.appsflyer.com/v2.0/s2s/inapps/app/web/${appId}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiToken}`,
      },
      body: JSON.stringify(afPayload),
      signal: AbortSignal.timeout(30000),
    });

    // Handle both plain text and JSON responses
    let result;
    const contentType = response.headers.get('content-type');

    if (contentType && contentType.includes('application/json')) {
      result = await response.json();
    } else {
      result = { message: await response.text() };
    }

    if (!response.ok) {
      console.error('[AppsFlyer Engagement] Error:', result);
      return { success: false, error: result.message || 'AppsFlyer API failed' };
    }

    console.log(`[AppsFlyer Engagement] ✅ ${eventType} sent successfully`);
    return { success: true };

  } catch (error) {
    console.error('[AppsFlyer Engagement] Network/processing error:', error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error'
    };
  }
}

/**
 * Course Created Event
 */
export async function sendCourseCreatedEvent(params: {
  userId: string;
  courseId: string;
  courseName: string;
  subject: string;
  difficulty: string;
}): Promise<AppsFlyerResponse> {
  return sendAppsFlyerEngagementEvent({
    userId: params.userId,
    eventType: 'course_created',
    eventValue: {
      course_id: params.courseId,
      course_name: params.courseName,
      subject: params.subject,
      difficulty: params.difficulty,
      content_type: 'educational',
    },
  });
}

/**
 * Course Completed Event
 */
export async function sendCourseCompletedEvent(params: {
  userId: string;
  courseId: string;
  courseName: string;
  completionPercentage: number;
  timeSpent: number;
}): Promise<AppsFlyerResponse> {
  return sendAppsFlyerEngagementEvent({
    userId: params.userId,
    eventType: 'course_completed',
    eventValue: {
      course_id: params.courseId,
      course_name: params.courseName,
      completion_percentage: params.completionPercentage,
      time_spent_minutes: Math.floor(params.timeSpent / 60),
      content_type: 'educational',
    },
  });
}

/**
 * Quiz Completed Event
 */
export async function sendQuizCompletedEvent(params: {
  userId: string;
  quizId: string;
  quizTopic: string;
  score: number;
  totalQuestions: number;
  accuracy: number;
}): Promise<AppsFlyerResponse> {
  return sendAppsFlyerEngagementEvent({
    userId: params.userId,
    eventType: 'quiz_completed',
    eventValue: {
      quiz_id: params.quizId,
      quiz_topic: params.quizTopic,
      score: params.score,
      total_questions: params.totalQuestions,
      accuracy_percentage: params.accuracy,
      content_type: 'assessment',
    },
  });
}

/**
 * Quiz Created Event
 */
export async function sendQuizCreatedEvent(params: {
  userId: string;
  quizId: string;
  quizTopic: string;
  questionCount: number;
}): Promise<AppsFlyerResponse> {
  return sendAppsFlyerEngagementEvent({
    userId: params.userId,
    eventType: 'quiz_created',
    eventValue: {
      quiz_id: params.quizId,
      quiz_topic: params.quizTopic,
      question_count: params.questionCount,
      content_type: 'assessment',
    },
  });
}

/**
 * AI Chat Started Event
 */
export async function sendAIChatStartedEvent(params: {
  userId: string;
  chatSessionId: string;
  topic: string;
}): Promise<AppsFlyerResponse> {
  return sendAppsFlyerEngagementEvent({
    userId: params.userId,
    eventType: 'ai_chat_started',
    eventValue: {
      chat_session_id: params.chatSessionId,
      topic: params.topic,
      feature: 'ai_assistant',
    },
  });
}

/**
 * AI Chat Completed Event
 */
export async function sendAIChatCompletedEvent(params: {
  userId: string;
  chatSessionId: string;
  messageCount: number;
  duration: number;
}): Promise<AppsFlyerResponse> {
  return sendAppsFlyerEngagementEvent({
    userId: params.userId,
    eventType: 'ai_chat_completed',
    eventValue: {
      chat_session_id: params.chatSessionId,
      message_count: params.messageCount,
      duration_seconds: Math.floor(params.duration / 1000),
      feature: 'ai_assistant',
    },
  });
}

/**
 * Certificate Issued Event
 */
export async function sendCertificateIssuedEvent(params: {
  userId: string;
  courseId: string;
  courseName: string;
  certificateType: string;
}): Promise<AppsFlyerResponse> {
  return sendAppsFlyerEngagementEvent({
    userId: params.userId,
    eventType: 'certificate_issued',
    eventValue: {
      course_id: params.courseId,
      course_name: params.courseName,
      certificate_type: params.certificateType,
      achievement_type: 'certification',
    },
  });
}

/**
 * Achievement Unlocked Event
 */
export async function sendAchievementUnlockedEvent(params: {
  userId: string;
  achievementId: string;
  achievementName: string;
  achievementType: string;
}): Promise<AppsFlyerResponse> {
  return sendAppsFlyerEngagementEvent({
    userId: params.userId,
    eventType: 'achievement_unlocked',
    eventValue: {
      achievement_id: params.achievementId,
      achievement_name: params.achievementName,
      achievement_type: params.achievementType,
    },
  });
}

/**
 * Lesson Completed Event
 */
export async function sendLessonCompletedEvent(params: {
  userId: string;
  lessonId: string;
  lessonName: string;
  courseId: string;
  timeSpent: number;
}): Promise<AppsFlyerResponse> {
  return sendAppsFlyerEngagementEvent({
    userId: params.userId,
    eventType: 'lesson_completed',
    eventValue: {
      lesson_id: params.lessonId,
      lesson_name: params.lessonName,
      course_id: params.courseId,
      time_spent_seconds: Math.floor(params.timeSpent / 1000),
      content_type: 'educational',
    },
  });
}

// Export event types for use in other services
export const APPSFLYER_ENGAGEMENT_EVENTS = {
  COURSE_CREATED: 'course_created',
  COURSE_COMPLETED: 'course_completed',
  QUIZ_COMPLETED: 'quiz_completed',
  QUIZ_CREATED: 'quiz_created',
  AI_CHAT_STARTED: 'ai_chat_started',
  AI_CHAT_COMPLETED: 'ai_chat_completed',
  CERTIFICATE_ISSUED: 'certificate_issued',
  ACHIEVEMENT_UNLOCKED: 'achievement_unlocked',
  LESSON_COMPLETED: 'lesson_completed',
} as const;