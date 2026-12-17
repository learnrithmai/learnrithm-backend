/**
 * AI Routes — /api/v2/ai
 *
 * All AI endpoints are protected by frontendSessionAuth + aiRateLimiter.
 * Every OpenAI call flows through the centralized service with cost tracking.
 */

import { Router } from "express";
import { asyncWrapper } from "@/middleware/asyncWrapper";
import { attachUserLanguage } from "@/middleware/attachUserLanguage";
import { dedupMutation } from "@/middleware/rateLimiter/requestDedup";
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
  getJobResult,
  cancelJob,
} from "@/controllers/course-generation-controller";
import { withAsyncJob } from "@/services/jobs/backgroundJobs";

const router = Router({ mergeParams: true });

// ---- Chat ----
router.post("/chat", asyncWrapper(chatCompletion));
router.post("/chat/stream", asyncWrapper(chatStream));
router.post("/chain-of-thought", asyncWrapper(chainOfThought));
router.post("/conversation-title", asyncWrapper(generateConversationTitle));
router.post("/chat-suggestions", asyncWrapper(getChatSuggestions));

// ---- Course / Content Generation ----
// withAsyncJob: opt-in background mode (body `async: true` or header
// `X-Async-Job: 1`) → 202 { jobId }; poll GET /ai/jobs/:jobId. Default
// stays synchronous. See services/jobs/backgroundJobs.ts.
// attachUserLanguage: fill body.language from the stored profile language
// (Settings preference) when the client didn't send one — BUG A1.
router.post("/generate-topics", attachUserLanguage(), asyncWrapper(withAsyncJob("topics", generateTopics, (b) => b.courseName as string)));
router.post("/generate-content", attachUserLanguage(), asyncWrapper(withAsyncJob("lesson", generateContent, (b) => b.subtopicTitle as string)));
router.post("/get-topic-content", attachUserLanguage(), asyncWrapper(withAsyncJob("lesson", getTopicContent, (b) => b.subtopicTitle as string)));

// ---- Quiz ----
router.post("/generate-quiz", attachUserLanguage(), asyncWrapper(withAsyncJob("quiz", generateQuiz, (b) => b.topic as string)));
router.post("/analyze-quiz-results", asyncWrapper(analyzeQuizResults));
router.post("/analyze-failed-questions", asyncWrapper(analyzeFailedQuestions));
router.post("/quiz-explain-video", asyncWrapper(quizExplainVideo));

// ---- Course Generation (async jobs) ----
// dedupMutation: the mobile client can double-fire generate-course (double
// tap, retry-on-transient). Each duplicate used to enqueue a second job AND
// burn a free-tier course from the quota. Same-body resubmits within 5s get
// a 409 instead.
router.post("/generate-course", dedupMutation, attachUserLanguage(), asyncWrapper(startCourseGeneration));
router.get("/jobs/:jobId", asyncWrapper(getJobStatus));
// Compatibility route: the mobile client (expo AIGenerationProgress) fetches
// the finished course from GET /ai/jobs/:jobId/result when the status payload
// lacks a result — this route did not exist and 404'd (BUG-013 landmine).
router.get("/jobs/:jobId/result", asyncWrapper(getJobResult));
router.delete("/jobs/:jobId", asyncWrapper(cancelJob));

export default router;
