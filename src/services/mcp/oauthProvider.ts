/**
 * OAuthServerProvider for the MCP connector. The SDK's handlers do the
 * protocol work (request parsing, client authentication, PKCE verification,
 * error responses); this class supplies Learnrithm's storage and policy:
 *
 *   /oauth/mcp/authorize → validate scopes + resource → redirect the learner
 *     to the web app's consent page with a signed consent request
 *   consent page → POST /api/v2/mcp/consent (grantService.approveConsent)
 *     → redirect back to the chatbot with ?code=
 *   /oauth/mcp/token → code (PKCE) or refresh token → opaque tokens
 *   /mcp → verifyAccessToken on every call (revocation is immediate)
 */
import type { Response } from "express";
import type { AuthorizationParams, OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import {
  InvalidGrantError,
  InvalidScopeError,
  InvalidTargetError,
  InvalidTokenError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import prisma from "@/config/db/prisma";
import { MCP_SUPPORTED_SCOPES, MCP_TTL, mcpConsentPageUrl, mcpResourceUrl } from "./config";
import { signConsentRequest } from "./crypto";
import { mcpClientsStore } from "./clientsStore";
import {
  findGrantByAccessToken,
  findGrantByCode,
  redeemCode,
  revokeByToken,
  revokeGrant,
  rotateRefreshToken,
} from "./grantService";

/** What tool handlers receive in `authInfo.extra`. */
export interface McpAuthExtra {
  userId: string;
  userEmail: string;
  userName: string | null;
  grantId: string;
  clientName: string | null;
  [key: string]: unknown;
}

/**
 * Unknown scopes are an error; known-but-unserved ones (the write scopes,
 * until the sync tools ship) are dropped — OAuth lets a server grant less
 * than was asked. No scope at all means every scope we serve.
 */
export function resolveRequestedScopes(requested: string[] | undefined): string[] {
  const asked = (requested ?? []).map((scope) => scope.trim()).filter(Boolean);
  if (asked.length === 0) return [...MCP_SUPPORTED_SCOPES];
  const known = /^(profile|progress|courses|quizzes|content):(read|write|create)$/;
  const unknown = asked.filter((scope) => !known.test(scope));
  if (unknown.length > 0) throw new InvalidScopeError(`Unknown scope: ${unknown.join(" ")}`);
  const granted = asked.filter((scope) => (MCP_SUPPORTED_SCOPES as readonly string[]).includes(scope));
  if (granted.length === 0) throw new InvalidScopeError("None of the requested scopes are available yet");
  return [...new Set(granted)];
}

/** RFC 8707: a resource indicator, if sent, must name this MCP server. */
export function assertOurResource(resource: URL | string | undefined | null): void {
  if (!resource) return;
  const normalize = (value: string) => value.replace(/#.*$/, "").replace(/\/$/, "");
  if (normalize(String(resource)) !== normalize(mcpResourceUrl().href)) {
    throw new InvalidTargetError(`Tokens are only issued for ${mcpResourceUrl().href}`);
  }
}

export class LearnrithmMcpOAuthProvider implements OAuthServerProvider {
  get clientsStore() {
    return mcpClientsStore;
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    const scopes = resolveRequestedScopes(params.scopes);
    assertOurResource(params.resource);

    const consentUrl = mcpConsentPageUrl();
    consentUrl.searchParams.set(
      "request",
      signConsentRequest({
        clientId: client.client_id,
        redirectUri: params.redirectUri,
        scopes,
        codeChallenge: params.codeChallenge,
        state: params.state,
        resource: params.resource?.href,
      }),
    );
    res.redirect(302, consentUrl.href);
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
    const grant = await findGrantByCode(client.client_id, authorizationCode);
    if (!grant?.codeChallenge) throw new InvalidGrantError("Invalid or expired authorization code");
    return grant.codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const grant = await findGrantByCode(client.client_id, authorizationCode);
    if (!grant) throw new InvalidGrantError("Invalid or expired authorization code");
    if (redirectUri !== undefined && redirectUri !== grant.redirectUri) {
      throw new InvalidGrantError("redirect_uri does not match the authorization request");
    }
    assertOurResource(resource);
    if (resource && grant.resource && resource.href.replace(/\/$/, "") !== grant.resource.replace(/\/$/, "")) {
      throw new InvalidGrantError("resource does not match the authorization request");
    }
    // PKCE was verified by the SDK's token handler before this call.
    const tokens = await redeemCode(grant, authorizationCode);
    if (!tokens) throw new InvalidGrantError("Authorization code already used");
    return tokens;
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    assertOurResource(resource);
    const outcome = await rotateRefreshToken(client.client_id, refreshToken, scopes);
    if (outcome.kind === "reused") {
      await revokeGrant({ grantId: outcome.grant.id, userId: outcome.grant.userId, reason: "refresh_token_reuse" });
      throw new InvalidGrantError("Refresh token was already used; the connection has been revoked");
    }
    if (outcome.kind === "widen") throw new InvalidScopeError("Cannot widen scopes on refresh; reconnect to grant more");
    if (outcome.kind === "invalid") throw new InvalidGrantError("Invalid or expired refresh token");

    const user = await prisma.user.findUnique({ where: { id: outcome.grant.userId }, select: { archived: true } });
    if (!user || user.archived) {
      await revokeGrant({ grantId: outcome.grant.id, userId: outcome.grant.userId, reason: "account_deleted" });
      throw new InvalidGrantError("This Learnrithm account is no longer active");
    }
    return outcome.tokens;
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const grant = await findGrantByAccessToken(token);
    if (!grant || grant.revokedAt || !grant.accessTokenExpiresAt) {
      throw new InvalidTokenError("Invalid or revoked access token");
    }
    const expiresAt = Math.floor(grant.accessTokenExpiresAt.getTime() / 1000);
    if (expiresAt <= Math.floor(Date.now() / 1000)) throw new InvalidTokenError("Access token expired");

    const user = await prisma.user.findUnique({
      where: { id: grant.userId },
      select: { id: true, email: true, name: true, archived: true },
    });
    if (!user || user.archived) throw new InvalidTokenError("This Learnrithm account is no longer active");

    const staleMs = MCP_TTL.lastUsedWriteSeconds * 1000;
    if (!grant.lastUsedAt || Date.now() - grant.lastUsedAt.getTime() > staleMs) {
      void prisma.mcpGrant
        .update({ where: { id: grant.id }, data: { lastUsedAt: new Date() } })
        .catch(() => undefined);
    }

    const extra: McpAuthExtra = {
      userId: user.id,
      userEmail: user.email,
      userName: user.name ?? null,
      grantId: grant.id,
      clientName: grant.clientName,
    };
    return {
      token,
      clientId: grant.clientId,
      scopes: grant.scopes,
      expiresAt,
      resource: grant.resource ? new URL(grant.resource) : undefined,
      extra,
    };
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    await revokeByToken(client.client_id, request.token);
  }
}

export const mcpOAuthProvider = new LearnrithmMcpOAuthProvider();
