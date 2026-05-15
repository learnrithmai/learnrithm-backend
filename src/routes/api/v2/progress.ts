import { Router } from "express";
import { getUserProgress } from "@/controllers/progress-controller";
import frontendSessionAuth from "@/middleware/auth/frontendSessionAuth";

const router = Router();

// Configure the routes
router.get("/progress", frontendSessionAuth, getUserProgress);

export default router;