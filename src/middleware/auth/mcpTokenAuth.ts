import type { RequestHandler } from "express";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { mcpOAuthProvider } from "@/services/mcp/oauthProvider";
import { mcpProtectedResourceMetadataUrl } from "@/services/mcp/config";

/**
 * Bearer auth for /mcp. Verifies the MCP access token on every request
 * (revoked grants and archived accounts fail immediately), sets `req.auth`
 * for the transport, and on 401 points the chatbot at the protected-resource
 * metadata so it can discover the OAuth server from the MCP URL alone.
 *
 * MCP tokens are opaque and stored hashed in McpGrant — they are never
 * accepted by the app's session auth, and app sessions are never accepted here.
 */
export function mcpTokenAuth(): RequestHandler {
  return requireBearerAuth({
    verifier: mcpOAuthProvider,
    resourceMetadataUrl: mcpProtectedResourceMetadataUrl().href,
  });
}
