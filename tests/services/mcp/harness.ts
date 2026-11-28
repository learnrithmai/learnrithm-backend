/**
 * HTTP helpers for MCP tests: build the app, connect a learner through the
 * real OAuth flow (register → authorize → consent → token), call tools.
 * The calling test file must vi.mock "@/config/db/prisma" and
 * "@/middleware/auth/frontendSessionAuth" (see mcpOAuthFlow.test.ts).
 */
import crypto from "node:crypto";
import express from "express";
import request from "supertest";
import { createMcpProtocolRouter } from "@/routes/mcp";
import mcpApiRouter from "@/routes/api/v2/mcp";

export const REDIRECT_URI = "https://claude.ai/api/mcp/auth_callback";
const MCP_ACCEPT = "application/json, text/event-stream";

export function buildMcpApp(): express.Express {
  const app = express();
  app.set("trust proxy", true);
  app.use(createMcpProtocolRouter());
  app.use(express.json());
  app.use("/api/v2/mcp", mcpApiRouter);
  return app;
}

export function pkce() {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

/** Full connect flow; returns the access token. Throws if any step fails. */
export async function connectLearner(app: express.Express, scope: string, clientName = "Claude"): Promise<string> {
  const registration = await request(app)
    .post("/oauth/mcp/register")
    .send({ client_name: clientName, redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: "none" });
  const clientId: string = registration.body.client_id;
  const { verifier, challenge } = pkce();
  const authorize = await request(app).get("/oauth/mcp/authorize").query({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope,
  });
  const consentRequest = new URL(authorize.headers.location).searchParams.get("request");
  const consent = await request(app).post("/api/v2/mcp/consent").send({ request: consentRequest, decision: "approve" });
  const code = new URL(consent.body.redirectTo).searchParams.get("code");
  const token = await request(app).post("/oauth/mcp/token").type("form").send({
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
  });
  if (token.status !== 200) throw new Error(`connect failed: ${token.status} ${JSON.stringify(token.body)}`);
  return token.body.access_token;
}

export function rpc(app: express.Express, accessToken: string, method: string, params: Record<string, unknown> = {}) {
  return request(app)
    .post("/mcp")
    .set("Authorization", `Bearer ${accessToken}`)
    .set("Accept", MCP_ACCEPT)
    .send({ jsonrpc: "2.0", id: 1, method, params });
}

/** tools/call → the tool result (structuredContent, content, isError). */
export async function callTool(app: express.Express, accessToken: string, name: string, args: Record<string, unknown> = {}) {
  const res = await rpc(app, accessToken, "tools/call", { name, arguments: args });
  if (res.status !== 200) throw new Error(`tools/call ${name} → HTTP ${res.status}`);
  return res.body.result as { structuredContent?: any; content: Array<{ text: string }>; isError?: boolean };
}
