/**
 * Client ID Metadata Documents (CIMD, draft-ietf-oauth-client-id-metadata-document,
 * MCP spec 2025-11-25). Instead of registering, a chatbot uses an https URL
 * as its client_id and publishes its client metadata there, e.g. ChatGPT's
 * https://chatgpt.com/oauth/client.json. ChatGPT prefers CIMD and its app
 * setup won't use a server that doesn't advertise it.
 *
 * We support CIMD clients as public clients (token_endpoint_auth_method
 * "none", PKCE required by the SDK): the document must offer "none".
 */
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import { z } from "zod";
import { mcpIssuerUrl, mcpWebAppUrl } from "./config";
import { fetchPublicHttps, SafeFetchError } from "./safeFetch";

/** draft §10.11 recommends reading at most 5 KB. ChatGPT's document is ~0.6 KB. */
const MAX_DOCUMENT_BYTES = 5 * 1024;
const FETCH_TIMEOUT_MS = 5_000;
/** Cache bounds (draft §6.2: respect Cache-Control, but enforce min and max). */
export const CIMD_CACHE_SECONDS = { default: 60 * 60, min: 60, max: 24 * 60 * 60 } as const;

const SUPPORTED_GRANT_TYPES = ["authorization_code", "refresh_token"];
const SECRET_AUTH_METHODS = new Set(["client_secret_post", "client_secret_basic", "client_secret_jwt"]);

export class ClientMetadataDocumentError extends Error {
  readonly transient: boolean;
  constructor(message: string, transient = false) {
    super(message);
    this.name = "ClientMetadataDocumentError";
    this.transient = transient;
  }
}

/**
 * Whether a client_id is a CIMD URL we'd fetch (draft §3): https, a path
 * other than "/", no userinfo, fragment or dot segments, and not one of our
 * own hosts. Dynamically registered client_ids are UUIDs, so they never match.
 */
export function isClientIdMetadataDocumentUrl(clientId: string): boolean {
  if (!clientId.startsWith("https://")) return false;
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return false;
  }
  if (url.username || url.password || url.hash || clientId.includes("#")) return false;
  if (url.pathname === "/" || url.pathname === "") return false;
  // Checked on the raw string: URL parsing would silently resolve them.
  if (/\/\.\.?(\/|$|\?)/.test(clientId)) return false;
  const ownHosts = new Set([mcpIssuerUrl().host, mcpWebAppUrl().host]);
  return !ownHosts.has(url.host);
}

const DocumentSchema = z
  .object({
    client_id: z.string(),
    client_name: z.string().max(200).optional(),
    client_uri: z.string().url().optional(),
    logo_uri: z.string().url().optional(),
    redirect_uris: z.array(z.string()).min(1).max(10),
    grant_types: z.array(z.string()).optional(),
    response_types: z.array(z.string()).optional(),
    token_endpoint_auth_method: z.string().optional(),
    token_endpoint_auth_methods_supported: z.array(z.string()).optional(),
    scope: z.string().optional(),
    client_secret: z.unknown().optional(),
    client_secret_expires_at: z.unknown().optional(),
  })
  .passthrough();

/** Cache lifetime from the document's Cache-Control, clamped to our bounds. */
export function cacheSecondsFrom(cacheControl: string | undefined): number {
  const maxAge = cacheControl && /(?:^|,)\s*max-age=(\d+)/i.exec(cacheControl)?.[1];
  const seconds = maxAge ? Number(maxAge) : CIMD_CACHE_SECONDS.default;
  return Math.min(CIMD_CACHE_SECONDS.max, Math.max(CIMD_CACHE_SECONDS.min, seconds));
}

/**
 * Validates a fetched document (draft §4–6) and returns it as the client
 * record the SDK expects. `isAllowedRedirectUri` is the same rule dynamic
 * registration applies.
 */
export function parseClientMetadataDocument(
  clientId: string,
  rawBody: string,
  isAllowedRedirectUri: (uri: string) => boolean,
): OAuthClientInformationFull {
  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    throw new ClientMetadataDocumentError("Client metadata document is not valid JSON");
  }
  const parsed = DocumentSchema.safeParse(json);
  if (!parsed.success) throw new ClientMetadataDocumentError(`Invalid client metadata document: ${parsed.error.message}`);
  const doc = parsed.data;

  // Simple string comparison, no normalisation (draft §3, §4.1).
  if (doc.client_id !== clientId) {
    throw new ClientMetadataDocumentError("client_id in the document does not match its URL");
  }
  if (doc.client_secret !== undefined || doc.client_secret_expires_at !== undefined) {
    throw new ClientMetadataDocumentError("Client metadata documents must not contain a client secret");
  }

  // Auth methods: the plural list wins; with neither field the method is "none" (draft §5).
  const methods = doc.token_endpoint_auth_methods_supported
    ?? (doc.token_endpoint_auth_method ? [doc.token_endpoint_auth_method] : ["none"]);
  if (methods.some((method) => SECRET_AUTH_METHODS.has(method))) {
    throw new ClientMetadataDocumentError("Client metadata documents must not use shared-secret authentication");
  }
  if (!methods.includes("none")) {
    throw new ClientMetadataDocumentError('This server accepts metadata-document clients as public clients ("none") only');
  }

  // Keep what we support; reject only when nothing is left (draft §6).
  const grantTypes = (doc.grant_types ?? ["authorization_code"]).filter((type) => SUPPORTED_GRANT_TYPES.includes(type));
  if (!grantTypes.includes("authorization_code")) {
    throw new ClientMetadataDocumentError("Client metadata document offers no supported grant type");
  }
  const responseTypes = (doc.response_types ?? ["code"]).filter((type) => type === "code");
  if (responseTypes.length === 0) {
    throw new ClientMetadataDocumentError("Client metadata document offers no supported response type");
  }

  const rejected = doc.redirect_uris.find((uri) => !isAllowedRedirectUri(uri));
  if (rejected) throw new ClientMetadataDocumentError(`redirect_uri not allowed: ${rejected}`);

  return {
    client_id: clientId,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    redirect_uris: doc.redirect_uris,
    grant_types: grantTypes,
    response_types: responseTypes,
    token_endpoint_auth_method: "none",
    ...(doc.client_name ? { client_name: doc.client_name } : {}),
    ...(doc.client_uri ? { client_uri: doc.client_uri } : {}),
    ...(doc.logo_uri ? { logo_uri: doc.logo_uri } : {}),
    ...(doc.scope ? { scope: doc.scope } : {}),
  };
}

/** Fetches and validates a CIMD client. Throws ClientMetadataDocumentError. */
export async function fetchClientMetadataDocument(
  clientId: string,
  isAllowedRedirectUri: (uri: string) => boolean,
): Promise<{ client: OAuthClientInformationFull; cacheSeconds: number }> {
  let fetched;
  try {
    fetched = await fetchPublicHttps(new URL(clientId), {
      maxBytes: MAX_DOCUMENT_BYTES,
      timeoutMs: FETCH_TIMEOUT_MS,
      accept: "application/json",
    });
  } catch (error) {
    const transient = error instanceof SafeFetchError ? error.transient : true;
    throw new ClientMetadataDocumentError(
      `Could not fetch client metadata document: ${error instanceof Error ? error.message : String(error)}`,
      transient,
    );
  }
  return {
    client: parseClientMetadataDocument(clientId, fetched.body, isAllowedRedirectUri),
    cacheSeconds: cacheSecondsFrom(fetched.cacheControl),
  };
}
