/**
 * AI Routes — /api/v2/ai
 *
 * All AI endpoints are protected by frontendSessionAuth + aiRateLimiter.
 * Every OpenAI call flows through the centralized service with cost tracking.
 */

import { Router } from "express";
import { asyncWrapper } from "@/middleware/asyncWrapper";
import {
  chatCompletion,
  chatStream,
  chainOfThought,
  generateTopics,
  generateContent,
  generateQuiz,
  analyzeQuizResults,
  analyzeFailedQuestions,
  getTopicContent,
  quizExplainVideo,
  generateConversationTitle,
  getChatSuggestions,
} from "@/controllers/ai-controller";
import {
  startCourseGeneration,
  getJobStatus,
  cancelJob,
} from "@/controllers/course-generation-controller";

const router = Router({ mergeParams: true });

// ---- Chat ----
router.post("/chat", asyncWrapper(chatCompletion));
router.post("/chat/stream", asyncWrapper(chatStream));
router.post("/chain-of-thought", asyncWrapper(chainOfThought));
router.post("/conversation-title", asyncWrapper(generateConversationTitle));
router.post("/chat-suggestions", asyncWrapper(getChatSuggestions));

// ---- Course / Content Generation ----
router.post("/generate-topics", asyncWrapper(generateTopics));
router.post("/generate-content", asyncWrapper(generateContent));
router.post("/get-topic-content", asyncWrapper(getTopicContent));

// ---- Quiz ----
router.post("/generate-quiz", asyncWrapper(generateQuiz));
router.post("/analyze-quiz-results", asyncWrapper(analyzeQuizResults));
router.post("/analyze-failed-questions", asyncWrapper(analyzeFailedQuestions));
router.post("/quiz-explain-video", asyncWrapper(quizExplainVideo));

// ---- Course Generation (async jobs) ----
router.post("/generate-course", asyncWrapper(startCourseGeneration));
router.get("/jobs/:jobId", asyncWrapper(getJobStatus));
router.delete("/jobs/:jobId", asyncWrapper(cancelJob));

export default router;
