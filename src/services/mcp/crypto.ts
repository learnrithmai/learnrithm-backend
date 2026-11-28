/**
 * Token, hash and signing helpers for the MCP OAuth server.
 *
 * - Codes and tokens are opaque 256-bit random strings with a recognisable
 *   prefix (secret scanners pick them up); only their SHA-256 is stored.
 * - Keys are derived from JWT_SECRET with HKDF under MCP-specific labels, so
 *   nothing signed here can be replayed as an app session JWT (or vice versa)
 *   and no new required secret is introduced. Rotating JWT_SECRET invalidates
 *   pending consent requests and stored client secrets; chatbots recover by
 *   re-registering.
 */
import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import { ENV } from "@/validations/envSchema";
import { MCP_TTL, mcpIssuerUrl } from "./config";

const TOKEN_PREFIX = {
  code: "lrn_mcp_code_",
  access: "lrn_mcp_at_",
  refresh: "lrn_mcp_rt_",
  apiKey: "lrn_mcp_key_",
} as const;

export type McpTokenKind = keyof typeof TOKEN_PREFIX;

export function generateMcpToken(kind: McpTokenKind): string {
  return TOKEN_PREFIX[kind] + crypto.randomBytes(32).toString("base64url");
}

export function hashMcpToken(token: string): string {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

function deriveKey(purpose: string): Buffer {
  return Buffer.from(crypto.hkdfSync("sha256", ENV.JWT_SECRET, "learnrithm-mcp", purpose, 32));
}

// ── Client secrets (AES-256-GCM at rest) ────────────────────────────────────
// The SDK's client authentication compares the presented secret with
// `client.client_secret`, so the store must be able to return the plaintext.

const SECRET_FORMAT_VERSION = "v1";

export function encryptClientSecret(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", deriveKey("client-secret"), iv);
  const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [SECRET_FORMAT_VERSION, iv, tag, ciphertext].map((p) => (typeof p === "string" ? p : p.toString("base64url"))).join(".");
}

/** Returns undefined when the value can't be decrypted (tampered, or JWT_SECRET rotated). */
export function decryptClientSecret(encoded: string): string | undefined {
  try {
    const [version, iv, tag, ciphertext] = encoded.split(".");
    if (version !== SECRET_FORMAT_VERSION || !iv || !tag || !ciphertext) return undefined;
    const decipher = crypto.createDecipheriv("aes-256-gcm", deriveKey("client-secret"), Buffer.from(iv, "base64url"));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64url")), decipher.final()]).toString("utf8");
  } catch {
    return undefined;
  }
}

// ── Consent requests (/authorize → web consent page → consent decision) ─────

export interface McpConsentRequest {
  clientId: string;
  redirectUri: string;
  scopes: string[];
  codeChallenge: string;
  state?: string;
  resource?: string;
}

const CONSENT_AUDIENCE = "learnrithm-mcp-consent";

export function signConsentRequest(request: McpConsentRequest): string {
  return jwt.sign({ req: request }, deriveKey("consent-request"), {
    algorithm: "HS256",
    audience: CONSENT_AUDIENCE,
    issuer: mcpIssuerUrl().href,
    expiresIn: MCP_TTL.consentRequestSeconds,
  });
}

/** Throws (jsonwebtoken errors) when the request is forged, expired or malformed. */
export function verifyConsentRequest(token: string): McpConsentRequest {
  const payload = jwt.verify(token, deriveKey("consent-request"), {
    algorithms: ["HS256"],
    audience: CONSENT_AUDIENCE,
    issuer: mcpIssuerUrl().href,
  }) as { req?: McpConsentRequest };
  const req = payload.req;
  if (
    !req ||
    typeof req.clientId !== "string" ||
    typeof req.redirectUri !== "string" ||
    typeof req.codeChallenge !== "string" ||
    !Array.isArray(req.scopes)
  ) {
    throw new Error("Malformed consent request");
  }
  return req;
}
