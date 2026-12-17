import { Router } from "express";
import { KitoOpenerHandler, KitoReplyHandler } from "@/controllers/kitoReplyController";

const router = Router({ mergeParams: true });

// Kito's reply to an onboarding answer (public; see kitoReplyRateLimiter).
router.post("/reply", KitoReplyHandler);
// A freshly worded opening question (web redeem page).
router.post("/opener", KitoOpenerHandler);

export default router;
