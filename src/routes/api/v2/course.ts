/**
 * Course Routes
 *
 * CRUD + progress + sharing + certificates:
 *  GET    /course                          — list user courses
 *  POST   /course                          — create/upsert course
 *  GET    /course/public/:publicId         — public course (no auth)
 *  GET    /course/share/:publicId          — shared course with topics (no auth)
 *  POST   /course/fix-completion-status    — fix courses stuck at 100%
 *  POST   /course/certificate/claim        — issue the certificate once earned (auth)
 *  GET    /course/:id/certificate/eligibility — what is left to earn it (auth)
 *  POST   /course/:id/assessment/start     — final assessment questions (auth)
 *  POST   /course/:id/assessment/submit    — grade the final assessment (auth)
 *  GET    /course/certificate/verify       — verify certificate (no auth)
 *  GET    /course/stats                    — course + quiz stats
 *  GET    /course/bookmarks                — my bookmarked courses (BUG-035)
 *  PUT    /course/:id/bookmark             — bookmark course (BUG-035)
 *  DELETE /course/:id/bookmark             — remove bookmark (BUG-035)
 *  GET    /course/:id/bookmark             — bookmark status (BUG-035)
 *  GET    /course/:id                      — get single course
 *  PUT    /course/:id                      — update course
 *  DELETE /course/:id                      — delete course
 *  POST   /course/:id/progress             — update progress
 *  POST   /course/:id/share                — toggle sharing
 *  GET    /course/:id/subtopics            — subtopic completions w/ certs
 *  GET    /course/:id/subtopic/completions — lightweight completions
 *  POST   /course/:id/subtopic/complete    — mark subtopic complete
 *  POST   /course/:id/complete             — mark course complete
 *  GET    /course/:identifier/topics       — get topics with progress (NEW)
 */

import { Router } from "express";
import { asyncWrapper } from "@/middleware/asyncWrapper";
import frontendSessionAuth from "@/middleware/auth/frontendSessionAuth";
import { aiRateLimiter } from "@/middleware/rateLimiter/aiRateLimiter";
import optionalFrontendSessionAuth from "@/middleware/auth/optionalFrontendSessionAuth";
import {
  listCourses,
  listDashboardCourses,
  createCourse,
  getCourse,
  updateCourse,
  deleteCourse,
  updateProgress,
  toggleShare,
  getSubtopicCompletions,
  getSubtopicCompletionList,
  completeSubtopic,
  completeCourse,
  fixCompletionStatus,
  getPublicCourse,
  getSharedCourse,
  copySharedCourse,
  lessonQuiz,
  getCourseStats,
  submitFeedback,
} from "@/controllers/course-controller";
import {
  claimCertificate,
  verifyCertificate,
  getCertificateEligibilityHandler,
  startAssessmentHandler,
  submitAssessmentHandler,
} from "@/controllers/certificate-controller";
import { certificateVerifyRateLimiter } from "@/middleware/rateLimiter/certificateVerifyRateLimiter";
import {
  addCourseBookmark,
  removeCourseBookmark,
  getCourseBookmarkStatus,
  listCourseBookmarks,
} from "@/controllers/courseBookmarkController";
import { createTopicsInBackground } from "@/controllers/courseTopicsController";
import { getCourseTopicsHandler as getCourseTopics } from "@/controllers/topicControllerSimple";
import { generateRoadmap } from "@/controllers/roadmapController";
import {
  buildRemediationHandler,
  getCourseReportHandler,
  getNextRecommendationHandler,
} from "@/controllers/adaptive-course-controller";

const router = Router();

// ─── Public routes (no auth) ──────────────────────────────────
router.get("/public/:publicId", optionalFrontendSessionAuth, asyncWrapper(getPublicCourse));
router.get("/share/:publicId", optionalFrontendSessionAuth, asyncWrapper(getSharedCourse));
router.get("/certificate/verify", certificateVerifyRateLimiter, asyncWrapper(verifyCertificate));

// ─── Protected routes (require auth) ──────────────────────────
router.get("/", frontendSessionAuth, asyncWrapper(listCourses));
router.get("/dashboard", frontendSessionAuth, asyncWrapper(listDashboardCourses));
router.post("/", frontendSessionAuth, asyncWrapper(createCourse));
router.post("/share/:publicId/copy", frontendSessionAuth, asyncWrapper(copySharedCourse));
router.post("/fix-completion-status", frontendSessionAuth, asyncWrapper(fixCompletionStatus));
router.post("/certificate/claim", frontendSessionAuth, asyncWrapper(claimCertificate));
router.get("/stats", frontendSessionAuth, asyncWrapper(getCourseStats));
router.post("/feedback", frontendSessionAuth, asyncWrapper(submitFeedback));

// ─── Course bookmarks (BUG-035 — per-user, server-side) ─────────────────
// NOTE: /bookmarks MUST be registered before GET /:id below, or Express
// would treat "bookmarks" as a course id.
router.get("/bookmarks", frontendSessionAuth, asyncWrapper(listCourseBookmarks));
router.put("/:id/bookmark", frontendSessionAuth, asyncWrapper(addCourseBookmark));
router.delete("/:id/bookmark", frontendSessionAuth, asyncWrapper(removeCourseBookmark));
router.get("/:id/bookmark", frontendSessionAuth, asyncWrapper(getCourseBookmarkStatus));

// ─── Adaptive / personalized (Professor Jerry course engine) ─────────────
router.post("/adaptive/remediation", frontendSessionAuth, aiRateLimiter, buildRemediationHandler);
router.get("/adaptive/next-recommendation", frontendSessionAuth, getNextRecommendationHandler);
router.post("/adaptive/next-recommendation", frontendSessionAuth, getNextRecommendationHandler);

// ─── Post-signup roadmap (auth + AI rate limit) ────────────────────
// LIGHT AI topic-structure for the "your plan" hook. Per-user AI call, so it
// sits behind frontendSessionAuth + aiRateLimiter like /ai/*.
router.post("/roadmap", frontendSessionAuth, aiRateLimiter, asyncWrapper(generateRoadmap));

// ─── Single course operations (require auth) ─────────────────
router.get("/:id", frontendSessionAuth, asyncWrapper(getCourse));
router.get("/:id/report", frontendSessionAuth, getCourseReportHandler);
router.put("/:id", frontendSessionAuth, asyncWrapper(updateCourse));
router.delete("/:id", frontendSessionAuth, asyncWrapper(deleteCourse));
router.post("/:id/progress", frontendSessionAuth, asyncWrapper(updateProgress));
router.post("/:id/share", frontendSessionAuth, asyncWrapper(toggleShare));
router.post("/:id/lesson-quiz", frontendSessionAuth, aiRateLimiter, asyncWrapper(lessonQuiz));
router.get("/:id/subtopics", frontendSessionAuth, asyncWrapper(getSubtopicCompletions));
router.get("/:id/subtopic/completions", frontendSessionAuth, asyncWrapper(getSubtopicCompletionList));
router.post("/:id/subtopic/complete", frontendSessionAuth, asyncWrapper(completeSubtopic));
router.post("/:id/complete", frontendSessionAuth, asyncWrapper(completeCourse));
// Certificate: what is left to do, and the AI-written, server-graded final assessment.
router.get("/:id/certificate/eligibility", frontendSessionAuth, asyncWrapper(getCertificateEligibilityHandler));
router.post("/:id/assessment/start", frontendSessionAuth, aiRateLimiter, asyncWrapper(startAssessmentHandler));
router.post("/:id/assessment/submit", frontendSessionAuth, asyncWrapper(submitAssessmentHandler));

// ─── Course topics operations (require auth) ─────────────────
router.get("/:identifier/topics", frontendSessionAuth, asyncWrapper(getCourseTopics));

// ─── Background topic creation (require auth) ───────────────────
router.post(
  "/:id/topics/create-background",
  frontendSessionAuth,
  asyncWrapper(createTopicsInBackground)
);

export default router;
