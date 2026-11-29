/**
 * OAuth client store for dynamic client registration (RFC 7591), backed by
 * the McpClient collection. Anyone can register a client, so registration is
 * where redirect URIs are constrained: the learner's consent is the real
 * gate, and the consent page shows the client's name and redirect host.
 */
import crypto from "node:crypto";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import { InvalidClientMetadataError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { McpClient } from "@prisma/client";
import prisma from "@/config/db/prisma";
import logger from "@/utils/chalkLogger";
import { decryptClientSecret, encryptClientSecret } from "./crypto";
import { recordMcpEvent } from "./audit";
import {
  ClientMetadataDocumentError,
  fetchClientMetadataDocument,
  isClientIdMetadataDocumentUrl,
} from "./clientMetadataDocument";

const MAX_REDIRECT_URIS = 10;
const MAX_CLIENT_NAME = 100;
const BLOCKED_SCHEMES = new Set(["javascript:", "data:", "file:", "vbscript:", "about:", "blob:", "ftp:", "ws:", "wss:"]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * https anywhere; http only on loopback (CLI clients such as Gemini CLI);
 * private-use schemes for native apps (RFC 8252 §7.1, e.g. cursor://).
 * Never javascript:/data:/file: and never a fragment.
 */
export function isAllowedRedirectUri(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.hash) return false;
  if (url.protocol === "https:") return true;
  if (url.protocol === "http:") return LOOPBACK_HOSTS.has(url.hostname);
  if (BLOCKED_SCHEMES.has(url.protocol)) return false;
  return /^[a-z][a-z0-9+.-]*:$/.test(url.protocol);
}

export function sanitizeClientName(name: unknown): string | undefined {
  if (typeof name !== "string") return undefined;
  // eslint-disable-next-line no-control-regex
  const cleaned = name.replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, MAX_CLIENT_NAME);
  return cleaned || undefined;
}

function toClientInfo(row: McpClient): OAuthClientInformationFull {
  const secret = row.clientSecretEnc ? decryptClientSecret(row.clientSecretEnc) : undefined;
  return {
    client_id: row.clientId,
    client_id_issued_at: row.clientIdIssuedAt,
    // A confidential client whose secret can no longer be decrypted gets an
    // unguessable placeholder, so authentication fails closed instead of
    // silently turning it into a public client.
    ...(row.clientSecretEnc ? { client_secret: secret ?? crypto.randomBytes(32).toString("hex") } : {}),
    ...(row.clientSecretExpiresAt != null ? { client_secret_expires_at: row.clientSecretExpiresAt } : {}),
    redirect_uris: row.redirectUris,
    grant_types: row.grantTypes,
    response_types: row.responseTypes,
    token_endpoint_auth_method: row.tokenEndpointAuthMethod,
    ...(row.clientName ? { client_name: row.clientName } : {}),
    ...(row.clientUri ? { client_uri: row.clientUri } : {}),
    ...(row.logoUri ? { logo_uri: row.logoUri } : {}),
    ...(row.scope ? { scope: row.scope } : {}),
  };
}

export async function getMcpClient(clientId: string): Promise<OAuthClientInformationFull | undefined> {
  if (isClientIdMetadataDocumentUrl(clientId)) return getMetadataDocumentClient(clientId);
  const row = await prisma.mcpClient.findUnique({ where: { clientId } });
  return row ? toClientInfo(row) : undefined;
}

// ─── Client ID Metadata Document clients (ChatGPT) ──────────────────────────
// Fetched documents are cached in memory (single backend instance) and kept
// in McpClient as the last known good copy, so a transient fetch failure
// doesn't break a connected chatbot (draft §6.2). Invalid documents are never
// cached.

const documentCache = new Map<string, { client: OAuthClientInformationFull; expiresAt: number }>();
const documentFetches = new Map<string, Promise<OAuthClientInformationFull | undefined>>();

/** Test hook. */
export function clearClientMetadataDocumentCache(): void {
  documentCache.clear();
  documentFetches.clear();
}

async function getMetadataDocumentClient(clientId: string): Promise<OAuthClientInformationFull | undefined> {
  const cached = documentCache.get(clientId);
  if (cached && cached.expiresAt > Date.now()) return cached.client;
  let pending = documentFetches.get(clientId);
  if (!pending) {
    pending = refreshMetadataDocumentClient(clientId).finally(() => documentFetches.delete(clientId));
    documentFetches.set(clientId, pending);
  }
  return pending;
}

async function refreshMetadataDocumentClient(clientId: string): Promise<OAuthClientInformationFull | undefined> {
  try {
    const { client, cacheSeconds } = await fetchClientMetadataDocument(clientId, isAllowedRedirectUri);
    const clientName = sanitizeClientName(client.client_name);
    const fields = {
      clientName: clientName ?? null,
      clientUri: client.client_uri ?? null,
      logoUri: client.logo_uri ?? null,
      redirectUris: client.redirect_uris.map(String),
      grantTypes: client.grant_types ?? ["authorization_code"],
      responseTypes: client.response_types ?? ["code"],
      tokenEndpointAuthMethod: "none",
      scope: client.scope ?? null,
    };
    const existing = await prisma.mcpClient.findUnique({ where: { clientId } });
    if (existing) {
      await prisma.mcpClient.update({ where: { clientId }, data: fields });
    } else {
      await prisma.mcpClient.create({
        data: { clientId, clientIdIssuedAt: client.client_id_issued_at ?? Math.floor(Date.now() / 1000), clientSecretEnc: null, clientSecretExpiresAt: null, ...fields },
      });
      recordMcpEvent({ action: "mcp_client_registered", clientId, clientName, entityId: clientId, success: true });
    }
    const resolved = { ...client, ...(clientName ? { client_name: clientName } : {}) };
    documentCache.set(clientId, { client: resolved, expiresAt: Date.now() + cacheSeconds * 1000 });
    return resolved;
  } catch (error) {
    const transient = error instanceof ClientMetadataDocumentError ? error.transient : true;
    logger.warning("MCP", `client metadata document ${clientId}: ${error instanceof Error ? error.message : String(error)}`);
    documentCache.delete(clientId);
    if (!transient) return undefined;
    // Network trouble or a 5xx: keep serving the last good copy, if any.
    const row = await prisma.mcpClient.findUnique({ where: { clientId } });
    return row ? toClientInfo(row) : undefined;
  }
}

export const mcpClientsStore: OAuthRegisteredClientsStore = {
  getClient: getMcpClient,

  async registerClient(client) {
    const redirectUris = (client.redirect_uris ?? []).map(String);
    if (redirectUris.length === 0 || redirectUris.length > MAX_REDIRECT_URIS) {
      throw new InvalidClientMetadataError(`redirect_uris must list between 1 and ${MAX_REDIRECT_URIS} URIs`);
    }
    const rejected = redirectUris.find((uri) => !isAllowedRedirectUri(uri));
    if (rejected) {
      throw new InvalidClientMetadataError(`redirect_uri not allowed: ${rejected}`);
    }

    // The SDK generates client_id/issued_at before calling the store; the
    // declared type omits them because a store may also mint its own.
    const generated = client as Partial<OAuthClientInformationFull>;
    const clientId = generated.client_id ?? crypto.randomUUID();
    const issuedAt = generated.client_id_issued_at ?? Math.floor(Date.now() / 1000);
    const clientName = sanitizeClientName(client.client_name);
    const authMethod = client.token_endpoint_auth_method ?? "client_secret_post";

    await prisma.mcpClient.create({
      data: {
        clientId,
        clientIdIssuedAt: issuedAt,
        clientSecretEnc: client.client_secret ? encryptClientSecret(client.client_secret) : null,
        clientSecretExpiresAt: client.client_secret_expires_at ?? null,
        clientName: clientName ?? null,
        clientUri: client.client_uri ?? null,
        logoUri: client.logo_uri ?? null,
        redirectUris,
        grantTypes: client.grant_types ?? ["authorization_code", "refresh_token"],
        responseTypes: client.response_types ?? ["code"],
        tokenEndpointAuthMethod: authMethod,
        scope: client.scope ?? null,
      },
    });

    recordMcpEvent({ action: "mcp_client_registered", clientId, clientName, entityId: clientId, success: true });

    return {
      ...client,
      client_id: clientId,
      client_id_issued_at: issuedAt,
      redirect_uris: redirectUris,
      token_endpoint_auth_method: authMethod,
      ...(clientName ? { client_name: clientName } : {}),
    };
  },
};
