import { Router } from "express";
import { KitoReplyHandler } from "@/controllers/kitoReplyController";

const router = Router({ mergeParams: true });

// Kito's reply to an onboarding answer (public; see kitoReplyRateLimiter).
router.post("/reply", KitoReplyHandler);

export default router;
