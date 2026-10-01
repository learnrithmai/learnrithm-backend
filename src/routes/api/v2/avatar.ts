/**
 * Avatar Tutor Routes — /api/v2/avatar
 *
 * Credit-metered avatar tutor (Anam). Protected by frontendSessionAuth at the
 * mount level; avatarRateLimiter guards the MINT route only — credits polling
 * and settle must never be throttled.
 */

import { Router } from "express";
import { asyncWrapper } from "@/middleware/asyncWrapper";
import {
  getCreditsHandler,
  startTutorSessionHandler,
  settleTutorSessionHandler,
} from "@/controllers/avatar-controller";
import { avatarRateLimiter } from "@/middleware/rateLimiter/avatarRateLimiter";

const router = Router({ mergeParams: true });

router.get("/credits", asyncWrapper(getCreditsHandler));
router.post("/session-token", avatarRateLimiter, asyncWrapper(startTutorSessionHandler));
router.post("/session/settle", asyncWrapper(settleTutorSessionHandler));

export default router;
