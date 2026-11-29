/**
 * McpGrant lifecycle: consent → authorization code → access/refresh tokens →
 * rotation → revocation. Every state change that must happen at most once
 * (code exchange, refresh rotation) is a conditional updateMany whose count
 * is checked, so concurrent requests can't both succeed.
 */
import crypto from "node:crypto";
import type { McpGrant, Prisma } from "@prisma/client";
import type { OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import prisma from "@/config/db/prisma";
import { MCP_READ_SCOPES, MCP_SCOPE_DESCRIPTIONS, MCP_TTL, isMcpScope, type McpScope } from "./config";
import { generateMcpToken, hashMcpToken, type McpConsentRequest } from "./crypto";
import { getMcpClient } from "./clientsStore";
import { recordMcpEvent } from "./audit";

export type McpRevokeReason =
  | "learner_disconnected"
  | "password_changed"
  | "account_deleted"
  | "client_revoked"
  | "refresh_token_reuse"
  | "replaced_by_new_grant";

export class McpConsentError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 = 400,
  ) {
    super(message);
    this.name = "McpConsentError";
  }
}

const REVOKED_TOKEN_FIELDS = {
  codeHash: null,
  codeChallenge: null,
  codeExpiresAt: null,
  accessTokenHash: null,
  accessTokenExpiresAt: null,
  refreshTokenHash: null,
} as const;

/**
 * "Not revoked" for Prisma on MongoDB. `revokedAt: null` alone matches only an
 * explicit null — NOT a document where the field was never written, and Prisma
 * omits unset optional fields on create. That mismatch made every code exchange
 * fail in production ("MCP authorization callback failed"), so match both.
 */
const NOT_REVOKED = { OR: [{ revokedAt: null }, { revokedAt: { isSet: false } }] } satisfies Prisma.McpGrantWhereInput;

function secondsFromNow(seconds: number): Date {
  return new Date(Date.now() + seconds * 1000);
}

function appendParams(redirectUri: string, params: Record<string, string | undefined>): string {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(key, value);
  }
  return url.href;
}

/** Re-checks a verified consent request against the live client record. */
async function loadConsentClient(request: McpConsentRequest) {
  const client = await getMcpClient(request.clientId);
  if (!client) throw new McpConsentError("This chatbot is no longer registered. Start the connection again.", 404);
  if (!client.redirect_uris.map(String).includes(request.redirectUri)) {
    throw new McpConsentError("This chatbot's sign-in address changed. Start the connection again.");
  }
  return client;
}

/** What the consent page shows: who is asking, for what, and where they'll be sent. */
export async function describeConsentRequest(request: McpConsentRequest) {
  const client = await loadConsentClient(request);
  const scopes = request.scopes.filter(isMcpScope);
  return {
    client: {
      id: client.client_id,
      name: client.client_name ?? "Unnamed MCP client",
      uri: client.client_uri ?? null,
      logoUri: client.logo_uri ?? null,
      redirectHost: new URL(request.redirectUri).host,
    },
    scopes: scopes.map((scope) => ({ scope, description: MCP_SCOPE_DESCRIPTIONS[scope] })),
  };
}

/**
 * The learner approved: create the grant with a one-time authorization code.
 * `approvedScopes` lets the learner untick scopes; it can only narrow.
 */
export async function approveConsent(params: {
  userId: string;
  userEmail?: string;
  request: McpConsentRequest;
  approvedScopes?: string[];
}): Promise<{ redirectTo: string; grantId: string }> {
  const { userId, request } = params;
  const client = await loadConsentClient(request);
  const requested = request.scopes.filter(isMcpScope);
  const scopes: McpScope[] = params.approvedScopes
    ? requested.filter((scope) => params.approvedScopes!.includes(scope))
    : requested;
  if (scopes.length === 0) throw new McpConsentError("Choose at least one permission to connect.");

  // Reconnecting the same chatbot replaces its previous grant.
  const replaced = await prisma.mcpGrant.updateMany({
    where: { userId, clientId: client.client_id, ...NOT_REVOKED },
    data: { revokedAt: new Date(), revokedReason: "replaced_by_new_grant", ...REVOKED_TOKEN_FIELDS },
  });

  const code = generateMcpToken("code");
  const grant = await prisma.mcpGrant.create({
    data: {
      userId,
      clientId: client.client_id,
      clientName: client.client_name ?? null,
      scopes,
      resource: request.resource ?? null,
      redirectUri: request.redirectUri,
      codeHash: hashMcpToken(code),
      codeChallenge: request.codeChallenge,
      codeExpiresAt: secondsFromNow(MCP_TTL.codeSeconds),
      revokedAt: null,
    },
  });

  recordMcpEvent({
    action: "mcp_grant_created",
    userId,
    userEmail: params.userEmail,
    clientId: client.client_id,
    clientName: client.client_name,
    entityId: grant.id,
    success: true,
  });
  if (replaced.count > 0) {
    recordMcpEvent({
      action: "mcp_grant_revoked",
      userId,
      clientId: client.client_id,
      clientName: client.client_name,
      entityId: "replaced_by_new_grant",
      success: true,
    });
  }

  return { redirectTo: appendParams(request.redirectUri, { code, state: request.state }), grantId: grant.id };
}

/** The learner said no: send the chatbot an OAuth access_denied. */
export async function denyConsent(params: { userId: string; request: McpConsentRequest }): Promise<{ redirectTo: string }> {
  const client = await loadConsentClient(params.request);
  recordMcpEvent({
    action: "mcp_grant_denied",
    userId: params.userId,
    clientId: client.client_id,
    clientName: client.client_name,
    success: true,
  });
  return {
    redirectTo: appendParams(params.request.redirectUri, {
      error: "access_denied",
      error_description: "The learner declined access",
      state: params.request.state,
    }),
  };
}

/** Pending, unexpired code for this client — or null. */
export async function findGrantByCode(clientId: string, code: string): Promise<McpGrant | null> {
  const grant = await prisma.mcpGrant.findFirst({
    where: { clientId, codeHash: hashMcpToken(code), ...NOT_REVOKED },
  });
  if (!grant || !grant.codeExpiresAt || grant.codeExpiresAt.getTime() < Date.now()) return null;
  return grant;
}

function issueTokenSet() {
  const accessToken = generateMcpToken("access");
  const refreshToken = generateMcpToken("refresh");
  return {
    accessToken,
    refreshToken,
    data: {
      accessTokenHash: hashMcpToken(accessToken),
      accessTokenExpiresAt: secondsFromNow(MCP_TTL.accessSeconds),
      refreshTokenHash: hashMcpToken(refreshToken),
      refreshTokenExpiresAt: secondsFromNow(MCP_TTL.refreshSeconds),
    },
  };
}

function toOAuthTokens(set: ReturnType<typeof issueTokenSet>, scopes: string[]): OAuthTokens {
  return {
    access_token: set.accessToken,
    token_type: "Bearer",
    expires_in: MCP_TTL.accessSeconds,
    refresh_token: set.refreshToken,
    scope: scopes.join(" "),
  };
}

/** Atomically consumes the code. Returns null if it was already used or has expired. */
export async function redeemCode(grant: McpGrant, code: string): Promise<OAuthTokens | null> {
  const set = issueTokenSet();
  const { count } = await prisma.mcpGrant.updateMany({
    where: { id: grant.id, codeHash: hashMcpToken(code), ...NOT_REVOKED, codeExpiresAt: { gt: new Date() } },
    data: { codeHash: null, codeChallenge: null, codeExpiresAt: null, lastUsedAt: new Date(), ...set.data },
  });
  return count === 1 ? toOAuthTokens(set, grant.scopes) : null;
}

export type RefreshOutcome =
  | { kind: "ok"; tokens: OAuthTokens; grant: McpGrant }
  | { kind: "invalid" }
  | { kind: "widen" }
  | { kind: "reused"; grant: McpGrant };

/**
 * Rotates a refresh token. Presenting the *previous* refresh token again is
 * treated as theft (OAuth 2.1 §4.3.1): the whole grant is revoked by the
 * caller. A request to widen scopes is refused before anything rotates, so
 * the client's current refresh token stays valid.
 */
export async function rotateRefreshToken(
  clientId: string,
  refreshToken: string,
  requestedScopes?: string[],
): Promise<RefreshOutcome> {
  const hash = hashMcpToken(refreshToken);
  const grant = await prisma.mcpGrant.findFirst({ where: { clientId, refreshTokenHash: hash } });

  if (!grant) {
    const reused = await prisma.mcpGrant.findFirst({
      where: { clientId, previousRefreshTokenHash: hash, ...NOT_REVOKED },
    });
    return reused ? { kind: "reused", grant: reused } : { kind: "invalid" };
  }
  if (grant.revokedAt || !grant.refreshTokenExpiresAt || grant.refreshTokenExpiresAt.getTime() < Date.now()) {
    return { kind: "invalid" };
  }
  if (requestedScopes?.length && !requestedScopes.every((scope) => grant.scopes.includes(scope))) {
    return { kind: "widen" };
  }

  const set = issueTokenSet();
  const { count } = await prisma.mcpGrant.updateMany({
    where: { id: grant.id, refreshTokenHash: hash, ...NOT_REVOKED },
    data: { previousRefreshTokenHash: hash, lastUsedAt: new Date(), ...set.data },
  });
  if (count !== 1) return { kind: "invalid" };
  return { kind: "ok", tokens: toOAuthTokens(set, grant.scopes), grant };
}

export async function findGrantByAccessToken(accessToken: string): Promise<McpGrant | null> {
  return prisma.mcpGrant.findFirst({ where: { accessTokenHash: hashMcpToken(accessToken) } });
}

/** RFC 7009 from the client: a refresh token ends the grant; an access token ends just that token. */
export async function revokeByToken(clientId: string, token: string): Promise<void> {
  const hash = hashMcpToken(token);
  const viaRefresh = await prisma.mcpGrant.findFirst({ where: { clientId, refreshTokenHash: hash, ...NOT_REVOKED } });
  if (viaRefresh) {
    await revokeGrant({ grantId: viaRefresh.id, userId: viaRefresh.userId, reason: "client_revoked" });
    return;
  }
  await prisma.mcpGrant.updateMany({
    where: { clientId, accessTokenHash: hash },
    data: { accessTokenHash: null, accessTokenExpiresAt: null },
  });
}

export async function revokeGrant(params: { grantId: string; userId: string; reason: McpRevokeReason }): Promise<boolean> {
  const where = { id: params.grantId, userId: params.userId, ...NOT_REVOKED };
  const grant = await prisma.mcpGrant.findFirst({ where, select: { clientId: true, clientName: true } });
  if (!grant) return false;
  const { count } = await prisma.mcpGrant.updateMany({
    where,
    data: { revokedAt: new Date(), revokedReason: params.reason, ...REVOKED_TOKEN_FIELDS },
  });
  if (count > 0) {
    recordMcpEvent({
      action: "mcp_grant_revoked",
      userId: params.userId,
      clientId: grant.clientId,
      clientName: grant.clientName,
      entityId: params.reason,
      success: true,
    });
  }
  return count > 0;
}

/** Password change, password reset, account deletion. Never throws. */
export async function revokeAllGrantsForUser(userId: string, reason: McpRevokeReason): Promise<number> {
  try {
    const { count } = await prisma.mcpGrant.updateMany({
      where: { userId, ...NOT_REVOKED },
      data: { revokedAt: new Date(), revokedReason: reason, ...REVOKED_TOKEN_FIELDS },
    });
    if (count > 0) {
      recordMcpEvent({ action: "mcp_grant_revoked", userId, entityId: reason, success: true });
    }
    return count;
  } catch (error) {
    recordMcpEvent({
      action: "mcp_grant_revoked",
      userId,
      entityId: reason,
      success: false,
      errorMessage: error instanceof Error ? error.message : String(error),
    });
    return 0;
  }
}

// ── Personal API key ────────────────────────────────────────────────────────
// For MCP apps that can't run the OAuth flow (spec: "Personal API key
// fallback"). It's an McpGrant with a long-lived access token and no refresh
// token, so /mcp verifies it, Connected AI lists it and every revoke path
// (disconnect, password change, account deletion) already covers it. Read-only
// scopes; one active key per learner — creating a new one replaces the old.

export const API_KEY_CLIENT_PREFIX = "api-key:";
export const API_KEY_CLIENT_NAME = "Personal API key";

export function isApiKeyGrant(grant: { clientId: string }): boolean {
  return grant.clientId.startsWith(API_KEY_CLIENT_PREFIX);
}

export async function createApiKey(params: {
  userId: string;
  userEmail?: string;
}): Promise<{ key: string; grantId: string; expiresAt: Date; scopes: string[] }> {
  const replaced = await prisma.mcpGrant.updateMany({
    where: { userId: params.userId, clientId: { startsWith: API_KEY_CLIENT_PREFIX }, ...NOT_REVOKED },
    data: { revokedAt: new Date(), revokedReason: "replaced_by_new_grant", ...REVOKED_TOKEN_FIELDS },
  });

  const key = generateMcpToken("apiKey");
  const expiresAt = secondsFromNow(MCP_TTL.apiKeySeconds);
  const scopes = [...MCP_READ_SCOPES];
  const clientId = `${API_KEY_CLIENT_PREFIX}${crypto.randomUUID()}`;
  const grant = await prisma.mcpGrant.create({
    data: {
      userId: params.userId,
      clientId,
      clientName: API_KEY_CLIENT_NAME,
      scopes,
      redirectUri: "urn:learnrithm:api-key",
      accessTokenHash: hashMcpToken(key),
      accessTokenExpiresAt: expiresAt,
      // No refresh token; this expiry keeps the key listed on Connected AI.
      refreshTokenExpiresAt: expiresAt,
      revokedAt: null,
    },
  });

  recordMcpEvent({
    action: "mcp_grant_created",
    userId: params.userId,
    userEmail: params.userEmail,
    clientId,
    clientName: API_KEY_CLIENT_NAME,
    entityId: grant.id,
    success: true,
  });
  if (replaced.count > 0) {
    recordMcpEvent({ action: "mcp_grant_revoked", userId: params.userId, clientName: API_KEY_CLIENT_NAME, entityId: "replaced_by_new_grant", success: true });
  }
  return { key, grantId: grant.id, expiresAt, scopes };
}

/** For the Connected AI page: chatbots that can still reach this learner's data. */
export async function listActiveGrants(userId: string) {
  const grants = await prisma.mcpGrant.findMany({
    where: { userId, ...NOT_REVOKED, refreshTokenExpiresAt: { gt: new Date() } },
    orderBy: { createdAt: "desc" },
    select: { id: true, clientId: true, clientName: true, scopes: true, createdAt: true, lastUsedAt: true, refreshTokenExpiresAt: true },
  });
  return grants.map((grant) => ({
    id: grant.id,
    kind: isApiKeyGrant(grant) ? ("api_key" as const) : ("oauth" as const),
    clientId: grant.clientId,
    clientName: grant.clientName ?? "Unnamed MCP client",
    scopes: grant.scopes,
    connectedAt: grant.createdAt,
    lastUsedAt: grant.lastUsedAt,
    ...(isApiKeyGrant(grant) ? { expiresAt: grant.refreshTokenExpiresAt } : {}),
  }));
}
