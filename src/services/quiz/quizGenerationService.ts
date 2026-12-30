import openaiService from '@/services/openai/openaiService';
import { prisma } from '@/config/db/prisma';
import {
  generateVirtualTopicId,
  parseVirtualTopicId,
  isVirtualTopicId,
  extractCourseId
} from '@/utils/virtualTopicId';
import { updateTopicProgressNew } from '@/services/course/topicProgressService';
import { attachExplanationVideos } from '@/services/quiz/quizExplanationVideos';

export interface QuizRequest {
  quizType: 'topic' | 'comprehensive';
  topicId: string | null;
  topicsCovered: string[];
}

export interface QuizValidationResult {
  valid: boolean;
  error?: string;
}

export interface QuizResult {
  success: boolean;
  quizId: string;
  questions: QuizQuestion[];
  quizType: 'topic' | 'comprehensive';
  totalQuestions: number;
  estimatedTimeMinutes: number;
}

export interface QuizQuestion {
  question: string;
  options: string[];
  correctAnswer: string;
  explanation: string;
  /** YouTube video id — the client plays it under the question on a wrong
   *  answer (attached best-effort at generation time). */
  explanationVideo?: string;
}

export interface Topic {
  id: string;
  title: string;
  content?: string;
  topicOrder?: number;
}

/**
 * Validate quiz generation request
 */
export function validateQuizRequest(request: QuizRequest): QuizValidationResult {
  if (request.quizType === 'topic') {
    if (!request.topicId) {
      return {
        valid: false,
        error: 'If quizType is "topic", topicId is required'
      };
    }
    if (request.topicsCovered && request.topicsCovered.length > 0) {
      return {
        valid: false,
        error: 'If quizType is "topic", topicsCovered must be empty'
      };
    }
  } else if (request.quizType === 'comprehensive') {
    if (request.topicId) {
      return {
        valid: false,
        error: 'If quizType is "comprehensive", topicId must be null'
      };
    }
    if (!request.topicsCovered || request.topicsCovered.length === 0) {
      return {
        valid: false,
        error: 'If quizType is "comprehensive", topicsCovered must contain all topic IDs'
      };
    }
  } else {
    return {
      valid: false,
      error: 'quizType must be either "topic" or "comprehensive"'
    };
  }

  return { valid: true };
}

/**
 * Generate a quiz for a single topic (5 questions)
 */
export async function generateTopicQuiz(topic: Topic): Promise<QuizResult> {
  const questions = await generateQuizQuestions(
    topic.content || topic.title,
    5 // 5 questions per topic
  );
  // YouTube explanation video per question (played on wrong answers).
  await attachExplanationVideos(questions, { topic: topic.title });

  return {
    success: true,
    quizId: `quiz-${Date.now()}`,
    questions,
    quizType: 'topic',
    totalQuestions: questions.length,
    estimatedTimeMinutes: Math.ceil(questions.length * 1.5) // ~1.5 min per question
  };
}

/**
 * Generate a comprehensive quiz covering multiple topics
 * Capped at 25 questions (5 topics × 5 questions)
 */
export async function generateComprehensiveQuiz(topics: Topic[]): Promise<QuizResult> {
  // Select topics for comprehensive quiz
  const selectedTopics = selectTopicsForComprehensiveQuiz(topics);

  let allQuestions: QuizQuestion[] = [];

  // Generate 5 questions per selected topic
  for (const topic of selectedTopics) {
    const topicQuestions = await generateQuizQuestions(
      topic.content || topic.title,
      5
    );
    await attachExplanationVideos(topicQuestions, { topic: topic.title });
    allQuestions = [...allQuestions, ...topicQuestions];
  }

  return {
    success: true,
    quizId: `quiz-${Date.now()}`,
    questions: allQuestions,
    quizType: 'comprehensive',
    totalQuestions: allQuestions.length,
    estimatedTimeMinutes: Math.ceil(allQuestions.length * 1.5)
  };
}

/**
 * Select topics for comprehensive quiz
 * Strategy: First 3 + Last 2 (capped at 5 topics max)
 */
function selectTopicsForComprehensiveQuiz(topics: Topic[]): Topic[] {
  if (topics.length <= 5) {
    return topics;
  }

  // First 3 topics (foundational)
  const firstThree = topics.slice(0, 3);

  // Last 2 topics (recent learning)
  const lastTwo = topics.slice(-2);

  return [...firstThree, ...lastTwo];
}

/**
 * Fetch topics by IDs for comprehensive quiz
 */
export async function fetchTopicsForQuiz(topicIds: string[]): Promise<Topic[]> {
  const topics = await prisma.course.findMany({
    where: {
      id: { in: topicIds }
    },
    select: {
      id: true,
      title: true,
      content: true,
      topicOrder: true
    },
    orderBy: {
      topicOrder: 'asc'
    }
  });

  return topics.map((topic) => ({
    id: topic.id,
    title: topic.title,
    content: topic.content,
    topicOrder: topic.topicOrder !== null ? Number(topic.topicOrder) : undefined,
  }));
}

/**
 * Generate quiz questions using OpenAI service
 * Helper function that wraps the OpenAI service call
 */
async function generateQuizQuestions(
  topicContent: string,
  numberOfQuestions: number
): Promise<QuizQuestion[]> {
  const result = await openaiService.generateQuiz({ feature: "quiz_generation",
    topic: topicContent,
    numberOfQuestions,
    difficulty: 'medium',
    educationLevel: 'intermediate',
    language: 'english'
  });

  // Parse the JSON response
  const parsed = JSON.parse(result.content);

  if (!parsed.questions || !Array.isArray(parsed.questions)) {
    throw new Error('Invalid quiz response format from OpenAI');
  }

  return parsed.questions;
}

/**
 * Enhanced quiz generation with virtual topic ID support
 * Generates a quiz for a lesson using its virtual topic ID
 * @param courseId - Course ID
 * @param moduleIndex - Zero-based module index
 * @param lessonIndex - Zero-based lesson index
 * @param theoryContent - Lesson content for quiz generation
 * @returns Quiz result with virtual topic ID
 */
export async function generateTopicQuizWithVirtualId(
  courseId: string,
  moduleIndex: number,
  lessonIndex: number,
  theoryContent: string
): Promise<QuizResult & { virtualTopicId: string }> {
  // Generate virtual topic ID
  const virtualTopicId = generateVirtualTopicId(courseId, moduleIndex, lessonIndex);

  // Generate quiz questions
  const questions = await generateQuizQuestions(theoryContent, 5);

  return {
    success: true,
    quizId: `quiz-${Date.now()}`,
    questions,
    quizType: 'topic',
    totalQuestions: questions.length,
    estimatedTimeMinutes: Math.ceil(questions.length * 1.5),
    virtualTopicId
  };
}

/**
 * Parse virtual topic ID and extract course/module/lesson info
 * Used for quiz progress tracking and navigation
 * @param virtualTopicId - Virtual topic ID to parse
 * @returns Parsed topic information or null
 */
export function parseQuizTopicId(virtualTopicId: string): {
  courseId: string;
  moduleIndex: number;
  lessonIndex: number;
} | null {
  return parseVirtualTopicId(virtualTopicId);
}

/**
 * Update quiz progress using virtual topic IDs
 * Integrates with the enhanced progress tracking system
 * @param userId - User ID
 * @param virtualTopicId - Virtual topic ID
 * @param score - Quiz score (0-100)
 * @param passed - Whether quiz was passed (typically score >= 70)
 */
export async function updateQuizProgressWithVirtualId(
  userId: string,
  virtualTopicId: string,
  score: number,
  passed: boolean
): Promise<void> {
  const parsed = parseVirtualTopicId(virtualTopicId);
  if (!parsed) {
    throw new Error(`Invalid virtual topic ID: ${virtualTopicId}`);
  }

  const { courseId, moduleIndex, lessonIndex } = parsed;

  // Update progress using enhanced tracking
  await updateTopicProgressNew({
    userId,
    courseIdentifier: courseId,
    moduleIndex,
    lessonIndex,
    status: passed ? 'completed' : 'in_progress',
    virtualTopicId
  });
}

/**
 * Get comprehensive quiz topics using virtual topic IDs
 * Handles both database and computed course structures
 * @param courseId - Course ID
 * @param moduleSizes - Array of lesson counts per module
 * @returns Array of topic IDs for comprehensive quiz
 */
export async function getComprehensiveQuizTopicIds(
  courseId: string,
  moduleSizes: number[]
): Promise<string[]> {
  // Select topics for comprehensive quiz (first 3 + last 2 strategy)
  const selectedModules: number[] = [];
  const totalModules = moduleSizes.length;

  // First 3 modules (or all if less than 3)
  for (let i = 0; i < Math.min(3, totalModules); i++) {
    if (moduleSizes[i] > 0) selectedModules.push(i);
  }

  // Last 2 modules (if different from first 3)
  for (let i = Math.max(0, totalModules - 2); i < totalModules; i++) {
    if (!selectedModules.includes(i) && moduleSizes[i] > 0) {
      selectedModules.push(i);
    }
  }

  // Generate virtual topic IDs for selected modules (use first lesson of each module)
  const topicIds: string[] = [];
  for (const moduleIndex of selectedModules) {
    topicIds.push(generateVirtualTopicId(courseId, moduleIndex, 0));
  }

  return topicIds;
}
