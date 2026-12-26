/**
 * AI Teacher Routes — /api/v2/teacher
 *
 * Protected by frontendSessionAuth at the mount level. teacherRateLimiter guards
 * class starts only; turns, heartbeats, token refresh and settle are metered by
 * the class's own time cap instead.
 */
import { Router } from "express";
import { asyncWrapper } from "@/middleware/asyncWrapper";
import {
  getTeacherAllowanceHandler,
  getTeacherPrefsHandler,
  getDailyClassHandler,
  saveTeacherPrefsHandler,
  settleTeacherSessionHandler,
  startTeacherSessionHandler,
  teacherHeartbeatHandler,
  teacherTokenHandler,
  teacherTurnHandler,
  teacherVoiceHandler,
} from "@/controllers/teacher-controller";
import { teacherRateLimiter, teacherVoiceRateLimiter } from "@/middleware/rateLimiter/teacherRateLimiter";

const router = Router({ mergeParams: true });

router.get("/allowance", asyncWrapper(getTeacherAllowanceHandler));
router.get("/prefs", asyncWrapper(getTeacherPrefsHandler));
router.get("/daily", asyncWrapper(getDailyClassHandler));
router.put("/prefs", asyncWrapper(saveTeacherPrefsHandler));
router.post("/session", teacherRateLimiter, asyncWrapper(startTeacherSessionHandler));
router.post("/turn", asyncWrapper(teacherTurnHandler));
router.post("/heartbeat", asyncWrapper(teacherHeartbeatHandler));
router.post("/token", asyncWrapper(teacherTokenHandler));
router.post("/session/settle", asyncWrapper(settleTeacherSessionHandler));
// Voice for quizzes (read questions aloud, hear answers): its own, looser limit.
router.post("/voice", teacherVoiceRateLimiter, asyncWrapper(teacherVoiceHandler));

export default router;
