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
 *  POST   /quiz/generate-from-bank            — quiz from real past-exam questions
 *                                               (ExamBankExam/ExamBankQuestion; auth required)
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
 *
 * Question of the day (answerable from the app, a push action or a widget):
 *  GET    /quiz/question-of-the-day           — today's question (no answer key)
 *  POST   /quiz/question-of-the-day/answer    — grade it; streak + XP once per day
 *  POST   /quiz/question-of-the-day/widget-token — 30-day token valid ONLY on the two above
 *
 * No-account play for the iOS App Clip and the web fallback pages (PUBLIC, per-IP limited):
 *  GET    /quiz/live/:code                    — session title, host first name, question count, state
 *  POST   /quiz/live/:code/join               — { nickname } → { guestId, guestToken }
 *  GET    /quiz/live/:code/questions          — questions without the answer key
 *  POST   /quiz/live/:code/answer             — { guestToken, questionIndex, selectedIndex } → graded
 *  GET    /quiz/live/:code/leaderboard        — first names + scores (?guestToken= marks "you")
 *  POST   /quiz/session/:sessionCode/guests   — (auth, host) { allowGuests } "Allow guests" vs "Accounts only"
 *  POST   /quiz/challenges                    — (auth) { quizResultId } → { challengeId, url }
 *  GET    /quiz/challenges/:id                — challenge + questions without the answer key
 *  POST   /quiz/challenges/:id/attempt        — { nickname, answers[] } → score vs the challenger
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
  getQuizResult,
  getDashboardQuizResults,
  createQuizResult,
  generatePersonalizedCourse,
  generateProgressiveCourse,
  getRecommendation,
  getRecommendationByTopic,
} from "@/controllers/quiz-result-controller";
import { uploadAndExtract } from "@/controllers/upload-controller";
import { generateQuiz } from "@/controllers/quizGenerationController";
import { withAsyncJob } from "@/services/jobs/backgroundJobs";
import { generateFromBank } from "@/controllers/examBankController";
import { getOnboardingSample } from "@/controllers/onboardingSampleController";
import { onboardingSampleRateLimiter } from "@/middleware/rateLimiter/onboardingRateLimiter";
import {
  getQuestionOfTheDayHandler,
  answerQuestionOfTheDayHandler,
  issueWidgetTokenHandler,
} from "@/controllers/questionOfTheDayController";
import { qotdAuth } from "@/middleware/auth/qotdWidgetAuth";

import {
  liveInfoHandler,
  liveJoinHandler,
  liveQuestionsHandler,
  liveAnswerHandler,
  liveLeaderboardHandler,
  createChallengeHandler,
  getChallengeHandler,
  attemptChallengeHandler,
  setGuestsAllowedHandler,
} from "@/controllers/clipGrowthController";
import { clipPublicRateLimiter, clipPublicWriteRateLimiter } from "@/middleware/rateLimiter/clipPublicRateLimiter";

const router = Router();

// ─── Public no-account play: live quiz guests + challenge links ─
router.get("/live/:code", clipPublicRateLimiter, asyncWrapper(liveInfoHandler));
router.post("/live/:code/join", clipPublicWriteRateLimiter, asyncWrapper(liveJoinHandler));
router.get("/live/:code/questions", clipPublicRateLimiter, asyncWrapper(liveQuestionsHandler));
router.post("/live/:code/answer", clipPublicRateLimiter, asyncWrapper(liveAnswerHandler));
router.get("/live/:code/leaderboard", clipPublicRateLimiter, asyncWrapper(liveLeaderboardHandler));
router.post("/session/:sessionCode/guests", frontendSessionAuth, asyncWrapper(setGuestsAllowedHandler));
router.post("/challenges", frontendSessionAuth, asyncWrapper(createChallengeHandler));
router.get("/challenges/:id", clipPublicRateLimiter, asyncWrapper(getChallengeHandler));
router.post("/challenges/:id/attempt", clipPublicWriteRateLimiter, asyncWrapper(attemptChallengeHandler));

// ─── Public onboarding route (NO auth) ────────────────────────
// Serves one curated, non-secret sample question for pre-signup onboarding.
// Light IP-based rate limit only (audit B-8 — anonymous abuse surface).
router.get(
  "/onboarding-sample",
  onboardingSampleRateLimiter,
  asyncWrapper(getOnboardingSample),
);

// ─── Protected routes (require auth) ───────────────────────────
// qotdAuth = the app session OR a widget token that is only valid on these two.
router.get("/question-of-the-day", asyncWrapper(qotdAuth), asyncWrapper(getQuestionOfTheDayHandler));
router.post("/question-of-the-day/answer", asyncWrapper(qotdAuth), asyncWrapper(answerQuestionOfTheDayHandler));
router.post("/question-of-the-day/widget-token", frontendSessionAuth, asyncWrapper(issueWidgetTokenHandler));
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
router.post("/generate", frontendSessionAuth, asyncWrapper(withAsyncJob("quiz", generateQuiz)));

// ─── Bank quiz generation (require auth) ──────────────────────
// Real ingested past-exam questions (zero AI tokens). Response follows the
// canonical quiz contract: { topic, difficulty, estimatedTimeMinutes, questions[] }.
/**
 * @swagger
 * /quiz/generate-from-bank:
 *   post:
 *     summary: Generate a quiz from the exam question bank
 *     tags: [Quiz]
 *     description: >
 *       Pulls real ingested past-exam questions matching the filter and returns
 *       the canonical quiz contract. Same response shape as AI generation, so
 *       results/analysis/mastery flows work unchanged.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [examSlug]
 *             properties:
 *               examSlug:
 *                 type: string
 *                 example: nysed-released
 *               subjectId:
 *                 type: string
 *               year:
 *                 type: string
 *                 example: "2024"
 *               questionCount:
 *                 type: integer
 *                 minimum: 1
 *                 maximum: 50
 *                 example: 10
 *               shuffle:
 *                 type: boolean
 *     responses:
 *       200:
 *         description: Quiz built from bank questions
 *       400:
 *         description: Missing examSlug or invalid questionCount
 *       404:
 *         description: Exam not found or no questions match the filter
 */
router.post(
  "/generate-from-bank",
  frontendSessionAuth,
  asyncWrapper(generateFromBank)
);

// ─── Quiz Result & Recommendation routes (require auth) ──────
router.post("/save-result", frontendSessionAuth, asyncWrapper(saveQuizResult));
router.get("/results", frontendSessionAuth, asyncWrapper(getQuizResults));
router.get("/results/:id", frontendSessionAuth, asyncWrapper(getQuizResult));
router.get("/dashboard", frontendSessionAuth, asyncWrapper(getDashboardQuizResults));
router.post("/results", frontendSessionAuth, asyncWrapper(createQuizResult));
router.post("/generate-personalized-course", frontendSessionAuth, asyncWrapper(generatePersonalizedCourse));
router.post("/generate-progressive-course", frontendSessionAuth, asyncWrapper(generateProgressiveCourse));
router.get("/recommendation/by-topic/:topic", frontendSessionAuth, asyncWrapper(getRecommendationByTopic));
router.get("/recommendation/:quizResultId", frontendSessionAuth, asyncWrapper(getRecommendation));

export default router;
