/** Weekly league — /api/v2/league (see controllers/xp-economy-controller.ts). */
import { Router } from "express";
import { asyncWrapper } from "@/middleware/asyncWrapper";
import frontendSessionAuth from "@/middleware/auth/frontendSessionAuth";
import { getLeagueHandler } from "@/controllers/xp-economy-controller";

const router = Router();
router.get("/", frontendSessionAuth, asyncWrapper(getLeagueHandler));
export default router;
