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
  settleTeacherSessionHandler,
  startTeacherSessionHandler,
  teacherHeartbeatHandler,
  teacherTokenHandler,
  teacherTurnHandler,
} from "@/controllers/teacher-controller";
import { teacherRateLimiter } from "@/middleware/rateLimiter/teacherRateLimiter";

const router = Router({ mergeParams: true });

router.get("/allowance", asyncWrapper(getTeacherAllowanceHandler));
router.post("/session", teacherRateLimiter, asyncWrapper(startTeacherSessionHandler));
router.post("/turn", asyncWrapper(teacherTurnHandler));
router.post("/heartbeat", asyncWrapper(teacherHeartbeatHandler));
router.post("/token", asyncWrapper(teacherTokenHandler));
router.post("/session/settle", asyncWrapper(settleTeacherSessionHandler));

export default router;
