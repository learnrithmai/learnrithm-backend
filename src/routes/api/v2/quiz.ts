/**
 * Quiz Routes
 *
 * Shared quiz session lifecycle:
 *  GET    /quiz/sessions                      — list user's sessions
 *  POST   /quiz/sessions                      — create session
 *  GET    /quiz/join/:sessionCode             — public join metadata
 *  POST   /quiz/session/:sessionCode/start    — get questions
 *  POST   /quiz/session/:sessionCode/submit   — submit answers
 *  GET    /quiz/session/:sessionCode/leaderboard — leaderboard (creator only)
 *  POST   /quiz/session/:sessionCode/close    — close session (creator only)
 *  POST   /quiz/invite-students               — email invitations
 *  POST   /quiz/upload-document               — document text extraction
 *
 * Quiz generation:
 *  POST   /quiz/generate                      — generate topic/comprehensive quiz
 *
 * Quiz results & recommendations:
 *  POST   /quiz/save-result                   — save quiz result (dedup + transaction)
 *  GET    /quiz/results                       — list quiz results
 *  POST   /quiz/results                       — create quiz result (simple)
 *  POST   /quiz/generate-personalized-course  — generate course from failed concepts
 *  POST   /quiz/generate-progressive-course   — fire-and-forget progressive course
 *  GET    /quiz/recommendation/:quizResultId  — get recommendation by quiz result
 *  GET    /quiz/recommendation/by-topic/:topic — get recommendation by topic
 *
 * Onboarding (Phase 1, RC-1):
 *  GET    /quiz/onboarding-sample             — PUBLIC curated sample question
 */
import { Router } from "express";
import { asyncWrapper } from "@/middleware/asyncWrapper";
import frontendSessionAuth from "@/middleware/auth/frontendSessionAuth";
import {
  listSessions,
  createSession,
  joinSession,
  startSession,
  submitSession,
  getLeaderboard,
  closeSession,
  inviteStudents,
} from "@/controllers/quiz-controller";
import {
  saveQuizResult,
  getQuizResults,
  getDashboardQuizResults,
  createQuizResult,
  generatePersonalizedCourse,
  generateProgressiveCourse,
  getRecommendation,
  getRecommendationByTopic,
} from "@/controllers/quiz-result-controller";
import { uploadAndExtract } from "@/controllers/upload-controller";
import { generateQuiz } from "@/controllers/quizGenerationController";
import { getOnboardingSample } from "@/controllers/onboardingSampleController";
import { onboardingSampleRateLimiter } from "@/middleware/rateLimiter/onboardingRateLimiter";

const router = Router();

// ─── Public onboarding route (NO auth) ────────────────────────
// Serves one curated, non-secret sample question for pre-signup onboarding.
// Light IP-based rate limit only (audit B-8 — anonymous abuse surface).
router.get(
  "/onboarding-sample",
  onboardingSampleRateLimiter,
  asyncWrapper(getOnboardingSample),
);

// ─── Protected routes (require auth) ───────────────────────────
router.get("/sessions", frontendSessionAuth, asyncWrapper(listSessions));
router.post("/sessions", frontendSessionAuth, asyncWrapper(createSession));

// ─── Public route (no auth needed to view session info) ────────
router.get("/join/:sessionCode", asyncWrapper(joinSession));

// ─── Session lifecycle (require auth) ──────────────────────────
router.post(
  "/session/:sessionCode/start",
  frontendSessionAuth,
  asyncWrapper(startSession)
);
router.post(
  "/session/:sessionCode/submit",
  frontendSessionAuth,
  asyncWrapper(submitSession)
);
router.get(
  "/session/:sessionCode/leaderboard",
  frontendSessionAuth,
  asyncWrapper(getLeaderboard)
);
router.post(
  "/session/:sessionCode/close",
  frontendSessionAuth,
  asyncWrapper(closeSession)
);

// ─── Utility routes (require auth) ────────────────────────────
router.post(
  "/invite-students",
  frontendSessionAuth,
  asyncWrapper(inviteStudents)
);
router.post("/upload-document", frontendSessionAuth, uploadAndExtract);
router.post("/generate", frontendSessionAuth, asyncWrapper(generateQuiz));

// ─── Quiz Result & Recommendation routes (require auth) ──────
router.post("/save-result", frontendSessionAuth, asyncWrapper(saveQuizResult));
router.get("/results", frontendSessionAuth, asyncWrapper(getQuizResults));
router.get("/dashboard", frontendSessionAuth, asyncWrapper(getDashboardQuizResults));
router.post("/results", frontendSessionAuth, asyncWrapper(createQuizResult));
router.post("/generate-personalized-course", frontendSessionAuth, asyncWrapper(generatePersonalizedCourse));
router.post("/generate-progressive-course", frontendSessionAuth, asyncWrapper(generateProgressiveCourse));
router.get("/recommendation/by-topic/:topic", frontendSessionAuth, asyncWrapper(getRecommendationByTopic));
router.get("/recommendation/:quizResultId", frontendSessionAuth, asyncWrapper(getRecommendation));

export default router;
