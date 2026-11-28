/**
 * Learner-facing MCP endpoints, called by the web app (app.learnrithm.com)
 * through its backend proxy with the learner's session:
 *
 *   GET    /api/v2/mcp/consent?request=…   what the consent page shows
 *   POST   /api/v2/mcp/consent             approve / deny → { redirectTo }
 *   GET    /api/v2/mcp/grants              Connected AI: connected chatbots
 *   DELETE /api/v2/mcp/grants/:grantId     Connected AI: disconnect
 *
 * The consent page navigates the browser to `redirectTo`, which carries the
 * authorization code (or access_denied) back to the chatbot.
 */
import type { Request, Response } from "express";
import { asyncWrapper } from "@/middleware/asyncWrapper";
import { verifyConsentRequest, type McpConsentRequest } from "@/services/mcp/crypto";
import {
  McpConsentError,
  approveConsent,
  denyConsent,
  describeConsentRequest,
  listActiveGrants,
  revokeGrant,
} from "@/services/mcp/grantService";
import type { McpConsentDecisionBody } from "@/validations/mcpSchema";

type SessionUser = { id: string; email: string };

const EXPIRED_REQUEST = "This connection request has expired or is invalid. Start the connection again from your chatbot.";

function readConsentRequest(token: string, res: Response): McpConsentRequest | null {
  try {
    return verifyConsentRequest(token);
  } catch {
    res.status(400).json({ error: EXPIRED_REQUEST, code: "MCP_CONSENT_REQUEST_INVALID" });
    return null;
  }
}

function sendConsentError(error: unknown, res: Response): boolean {
  if (error instanceof McpConsentError) {
    res.status(error.status).json({ error: error.message, code: "MCP_CONSENT_ERROR" });
    return true;
  }
  return false;
}

export const getMcpConsent = asyncWrapper(async (req: Request, res: Response) => {
  const request = readConsentRequest(String(req.query.request), res);
  if (!request) return;
  try {
    const details = await describeConsentRequest(request);
    res.json({ success: true, ...details, account: { email: (req.user as SessionUser).email } });
  } catch (error) {
    if (!sendConsentError(error, res)) throw error;
  }
});

export const postMcpConsent = asyncWrapper(async (req: Request, res: Response) => {
  const body = req.body as McpConsentDecisionBody;
  const request = readConsentRequest(body.request, res);
  if (!request) return;
  const user = req.user as SessionUser;
  try {
    const result =
      body.decision === "approve"
        ? await approveConsent({ userId: user.id, userEmail: user.email, request, approvedScopes: body.scopes })
        : await denyConsent({ userId: user.id, request });
    res.json({ success: true, redirectTo: result.redirectTo });
  } catch (error) {
    if (!sendConsentError(error, res)) throw error;
  }
});

export const listMcpGrants = asyncWrapper(async (req: Request, res: Response) => {
  const grants = await listActiveGrants((req.user as SessionUser).id);
  res.json({ success: true, grants });
});

export const deleteMcpGrant = asyncWrapper(async (req: Request, res: Response) => {
  const revoked = await revokeGrant({
    grantId: req.params.grantId,
    userId: (req.user as SessionUser).id,
    reason: "learner_disconnected",
  });
  if (!revoked) {
    res.status(404).json({ error: "No active connection with that id", code: "MCP_GRANT_NOT_FOUND" });
    return;
  }
  res.json({ success: true });
});
