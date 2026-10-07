import { Router } from "express";
import { AdIntentHandler } from "@/controllers/adsIntentController";

const router = Router({ mergeParams: true });

// Ad-targeting intent for the Hola (TPC/Prebid) banner in the expo app.
router.post("/intent", AdIntentHandler);

export default router;
