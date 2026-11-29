/**
 * MCP protocol surface — what chatbots (Claude, ChatGPT, Gemini, …) talk to:
 *
 *   GET  /.well-known/oauth-protected-resource[/mcp]   RFC 9728
 *   GET  /.well-known/oauth-authorization-server       RFC 8414
 *   GET  /oauth/mcp/authorize   → learner's consent page on the web app
 *   POST /oauth/mcp/token       code (PKCE S256) / refresh_token
 *   POST /oauth/mcp/register    dynamic client registration (RFC 7591)
 *   POST /oauth/mcp/revoke      RFC 7009
 *   POST /mcp                   Streamable HTTP, stateless, JSON responses
 *
 * Mounted in server.ts BEFORE the browser-oriented middleware (origin
 * whitelist, bot filter, per-IP limiter, GET dedup): callers are chatbot
 * servers sharing IPs, authenticated by bearer token, not cookies. This
 * router brings its own CORS (no credentials), body parsing and limits.
 *
 * The learner-facing half (consent decision, Connected AI list/revoke) lives
 * under /api/v2/mcp with the normal app middleware and session auth.
 */
import express, { Router, type Request, type Response } from "express";
import cors from "cors";
import type { OAuthMetadata, OAuthProtectedResourceMetadata } from "@modelcontextprotocol/sdk/shared/auth.js";
import { authorizationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/authorize.js";
import { tokenHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/token.js";
import { clientRegistrationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/register.js";
import { revocationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/revoke.js";
import { metadataHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/metadata.js";
import { asyncWrapper } from "@/middleware/asyncWrapper";
import { mcpTokenAuth } from "@/middleware/auth/mcpTokenAuth";
import { oauthClientBasicAuth } from "@/middleware/auth/oauthClientBasicAuth";
import { mcpRateLimiter } from "@/middleware/rateLimiter/mcpRateLimiter";
import { getClientIp } from "@/utils/clientIp";
import { MCP_SUPPORTED_SCOPES, mcpIssuerUrl, mcpOAuthEndpoint, mcpResourceUrl } from "@/services/mcp/config";
import { mcpOAuthProvider } from "@/services/mcp/oauthProvider";
import { handleMcpPost } from "@/services/mcp/server";

/** express-rate-limit options as the SDK handlers accept them (it's the SDK's dependency, not ours). */
type RateLimitOptions = Exclude<NonNullable<Parameters<typeof tokenHandler>[0]["rateLimit"]>, false>;

/**
 * Per-IP limits sized for chatbot servers: many learners' token refreshes and
 * registrations arrive from the same provider IPs. Keyed on the real client
 * IP (Cloudflare-aware) rather than express-rate-limit's req.ip handling.
 */
function ipLimit(windowMs: number, max: number): RateLimitOptions {
  return { windowMs, max, keyGenerator: (req) => getClientIp(req as Request), validate: false };
}

export function buildMcpMetadata() {
  const issuer = mcpIssuerUrl().origin;
  const scopes = [...MCP_SUPPORTED_SCOPES];
  const authorizationServer: OAuthMetadata = {
    issuer,
    authorization_endpoint: mcpOAuthEndpoint("authorize").href,
    token_endpoint: mcpOAuthEndpoint("token").href,
    registration_endpoint: mcpOAuthEndpoint("register").href,
    revocation_endpoint: mcpOAuthEndpoint("revoke").href,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    // client_secret_basic is what ChatGPT uses: its app setup read metadata
    // without it and stopped before registering. Every MCP server it connects
    // to (Notion, Linear, Atlassian, Cloudflare…) offers it. See
    // oauthClientBasicAuth. revocation_endpoint_auth_methods_supported is
    // left out, as those servers do: the RFC 8414 default is basic, and post
    // and none work too.
    token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post", "none"],
    // ChatGPT identifies itself with a Client ID Metadata Document
    // (https://chatgpt.com/oauth/client.json) and its app setup refuses
    // servers without this ("CIMD is unavailable…"). See clientMetadataDocument.
    client_id_metadata_document_supported: true,
    scopes_supported: scopes,
  };
  const protectedResource: OAuthProtectedResourceMetadata = {
    resource: mcpResourceUrl().href,
    authorization_servers: [issuer],
    scopes_supported: scopes,
    bearer_methods_supported: ["header"],
    resource_name: "Learnrithm",
  };
  return { authorizationServer, protectedResource };
}

function methodNotAllowed(_req: Request, res: Response): void {
  res
    .status(405)
    .set("Allow", "POST")
    .json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed: this MCP server is stateless, use POST." }, id: null });
}

export function createMcpProtocolRouter(): Router {
  const router = Router();
  const provider = mcpOAuthProvider;
  const { authorizationServer, protectedResource } = buildMcpMetadata();

  // Discovery. The /mcp-suffixed form is what RFC 9728 clients derive from
  // the MCP URL; the bare form serves older clients.
  router.use("/.well-known/oauth-protected-resource/mcp", metadataHandler(protectedResource));
  router.use("/.well-known/oauth-protected-resource", metadataHandler(protectedResource));
  router.use("/.well-known/oauth-authorization-server", metadataHandler(authorizationServer));

  // OAuth 2.1 endpoints (SDK handlers: parsing, client auth, PKCE, errors).
  router.use("/oauth/mcp/authorize", authorizationHandler({ provider, rateLimit: ipLimit(15 * 60_000, 100) }));
  router.use("/oauth/mcp/token", ...oauthClientBasicAuth(), tokenHandler({ provider, rateLimit: ipLimit(15 * 60_000, 2_000) }));
  router.use(
    "/oauth/mcp/register",
    clientRegistrationHandler({
      clientsStore: provider.clientsStore,
      // Refresh tokens live 30 days and rotate; a secret that expired under
      // them would silently break long-lived connections.
      clientSecretExpirySeconds: 0,
      rateLimit: ipLimit(60 * 60_000, 500),
    }),
  );
  router.use("/oauth/mcp/revoke", ...oauthClientBasicAuth(), revocationHandler({ provider, rateLimit: ipLimit(15 * 60_000, 2_000) }));

  // The MCP endpoint. Bearer tokens, no cookies → any origin may call it.
  const mcpCors = cors({
    origin: "*",
    methods: ["GET", "POST", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "Accept", "Mcp-Session-Id", "Mcp-Protocol-Version", "Last-Event-ID"],
    exposedHeaders: ["Mcp-Session-Id", "WWW-Authenticate"],
    maxAge: 86_400,
  });
  router.options("/mcp", mcpCors);
  router.post("/mcp", mcpCors, express.json({ limit: "1mb" }), mcpTokenAuth(), mcpRateLimiter, asyncWrapper(handleMcpPost));
  router.get("/mcp", mcpCors, methodNotAllowed);
  router.delete("/mcp", mcpCors, methodNotAllowed);

  return router;
}
