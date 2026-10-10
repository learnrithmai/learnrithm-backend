/**
 * Email-provider webhook routes — PUBLIC by design: authenticity comes from
 * the producer-signature HMAC validated inside the handler (Zoho CPaaS has no
 * session), so no frontendSessionAuth here. Raw body is required because the
 * HMAC covers the exact bytes Zoho sent.
 */
import { Router, raw } from "express";
import { zeptomailWebhookHandler } from "@/controllers/email-webhook-controller";

const router = Router();

router.post("/zeptomail", raw({ type: () => true, limit: "1mb" }), zeptomailWebhookHandler);

export default router;
