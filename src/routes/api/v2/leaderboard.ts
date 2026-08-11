/**
 * Leaderboard Routes — /api/v2/leaderboard
 *
 * GET /api/v2/leaderboard
 *   ?scope=all-time|weekly   (default: all-time)
 *   ?aroundMe=true           center window on the requesting user's rank
 *   ?limit=20                window/top-N size (1–100)
 */
import { Router } from "express";
import { getLeaderboard } from "@/controllers/daily-task-controller";
import { asyncWrapper } from "@/middleware/asyncWrapper";
import frontendSessionAuth from "@/middleware/auth/frontendSessionAuth";

const router = Router();

router.get("/", frontendSessionAuth, asyncWrapper(getLeaderboard));

export default router;
