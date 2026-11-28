import { Router } from "express";
import frontendSessionAuth from "@/middleware/auth/frontendSessionAuth";
import { validate } from "@/utils/zodUtils";
import { deleteMcpGrant, getMcpConsent, listMcpGrants, postMcpApiKey, postMcpConsent } from "@/controllers/mcp-oauth-controller";
import { mcpConsentDecisionSchema, mcpConsentQuerySchema, mcpGrantParamsSchema } from "@/validations/mcpSchema";

/** Consent + Connected AI for the web app. The protocol endpoints are in routes/mcp. */
const router = Router();

router.get("/consent", frontendSessionAuth, validate(mcpConsentQuerySchema), getMcpConsent);
router.post("/consent", frontendSessionAuth, validate(mcpConsentDecisionSchema), postMcpConsent);
router.get("/grants", frontendSessionAuth, listMcpGrants);
router.delete("/grants/:grantId", frontendSessionAuth, validate(mcpGrantParamsSchema), deleteMcpGrant);
router.post("/api-keys", frontendSessionAuth, postMcpApiKey);

export default router;
