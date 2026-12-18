/** Coin shop — /api/v2/shop (see controllers/xp-economy-controller.ts). */
import { Router } from "express";
import { asyncWrapper } from "@/middleware/asyncWrapper";
import frontendSessionAuth from "@/middleware/auth/frontendSessionAuth";
import { getShopHandler, purchaseHandler } from "@/controllers/xp-economy-controller";

const router = Router();
router.get("/", frontendSessionAuth, asyncWrapper(getShopHandler));
router.post("/purchase", frontendSessionAuth, asyncWrapper(purchaseHandler));
export default router;
