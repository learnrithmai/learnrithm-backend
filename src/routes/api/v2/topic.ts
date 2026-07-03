/**
 * Topic Routes
 *
 * Topic/lesson management:
 *  GET    /course/:courseId/topics         — get all topics for a course
 *  GET    /course/:courseId/topics/by-module — get topics grouped by module
 *  GET    /topic/:topicId                  — get single topic
 *  POST   /topic/:topicId/complete         — mark topic complete
 *  GET    /topic/:topicId/next-step        — get next step after topic
 */

import { Router } from 'express';
import { asyncWrapper } from '@/middleware/asyncWrapper';
import frontendSessionAuth from '@/middleware/auth/frontendSessionAuth';
import {
  getCourseTopicsHandler,
  getTopicHandler,
  completeTopicHandler,
  getNextTopicHandler,
  getModulesHandler,
} from '@/controllers/topicControllerSimple';

const router = Router();

// ─── Public routes (no auth) ──────────────────────────────────
// Note: These use frontendSessionAuth but could be made public if needed

// ─── Protected routes (require auth) ──────────────────────────

/**
 * GET /api/v2/course/:courseId/topics
 * Get all topics for a course with progress tracking
 */
router.get('/course/:courseId/topics', frontendSessionAuth, asyncWrapper(getCourseTopicsHandler));

/**
 * GET /api/v2/course/:courseId/topics/by-module
 * Get topics grouped by module
 */
router.get('/course/:courseId/topics/by-module', frontendSessionAuth, asyncWrapper(getModulesHandler));

/**
 * GET /api/v2/topic/:topicId
 * Get a single topic by ID
 */
router.get('/topic/:topicId', frontendSessionAuth, asyncWrapper(getTopicHandler));

/**
 * POST /api/v2/topic/:topicId/complete
 * Mark a topic/lesson as completed
 */
router.post('/topic/:topicId/complete', frontendSessionAuth, asyncWrapper(completeTopicHandler));

/**
 * GET /api/v2/topic/:topicId/next-step
 * Get the next topic after completing current topic
 */
router.get('/topic/:topicId/next-step', frontendSessionAuth, asyncWrapper(getNextTopicHandler));

export default router;
