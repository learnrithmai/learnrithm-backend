/**
 * Client ID Metadata Documents (CIMD): how ChatGPT identifies itself. Unit
 * checks on URL/document validation and the SSRF guard, then the full
 * connect flow with ChatGPT's real document (fetch mocked).
 */
import crypto from "node:crypto";
import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakePrisma, type FakePrisma } from "./fakePrisma";

const state = vi.hoisted(() => ({
  prisma: undefined as unknown as FakePrisma,
  sessionUser: { id: "", email: "" },
  fetch: vi.fn(),
}));

vi.mock("@/config/db/prisma", () => {
  const proxy = new Proxy({}, { get: (_target, key) => (state.prisma as any)[key] });
  return { default: proxy, prisma: proxy };
});
vi.mock("@/middleware/auth/frontendSessionAuth", () => ({
  default: (req: any, _res: any, next: any) => {
    req.user = { ...state.sessionUser };
    next();
  },
}));
vi.mock("@/services/mcp/safeFetch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/mcp/safeFetch")>()),
  fetchPublicHttps: (...args: unknown[]) => state.fetch(...args),
}));

import { SafeFetchError, isPublicAddress } from "@/services/mcp/safeFetch";
import {
  cacheSecondsFrom,
  isClientIdMetadataDocumentUrl,
  parseClientMetadataDocument,
} from "@/services/mcp/clientMetadataDocument";
import { clearClientMetadataDocumentCache, getMcpClient, isAllowedRedirectUri } from "@/services/mcp/clientsStore";
import { createMcpProtocolRouter } from "@/routes/mcp";
import mcpApiRouter from "@/routes/api/v2/mcp";

/** Verbatim from https://chatgpt.com/oauth/client.json (2026-11-29). */
const CHATGPT_ID = "https://chatgpt.com/oauth/client.json";
const CHATGPT_REDIRECT = "https://chatgpt.com/connector_platform_oauth_redirect";
const CHATGPT_DOC = {
  client_id: CHATGPT_ID,
  client_uri: "https://chatgpt.com/",
  redirect_uris: [CHATGPT_REDIRECT],
  token_endpoint_auth_method: "private_key_jwt",
  token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
  grant_types: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:jwt-bearer"],
  response_types: ["code"],
  client_name: "ChatGPT",
  logo_uri: "https://persistent.oaistatic.com/sonic/misc/openai-logo.png",
  token_endpoint_auth_signing_alg: "RS256",
  jwks_uri: "https://chatgpt.com/oauth/jwks.json",
};

const parse = (doc: unknown, id = CHATGPT_ID) => parseClientMetadataDocument(id, JSON.stringify(doc), isAllowedRedirectUri);

describe("client_id URL rules", () => {
  it.each([CHATGPT_ID, "https://chatgpt.com/oauth/abc123/client.json", "https://example.com:8443/client"])(
    "treats %s as a metadata document URL",
    (id) => expect(isClientIdMetadataDocumentUrl(id)).toBe(true),
  );
  it.each([
    "4f1c2c1e-0b0a-4a8e-9f62-0c7f9a6c2d11", // dynamically registered
    "http://chatgpt.com/oauth/client.json",
    "https://chatgpt.com/",
    "https://chatgpt.com",
    "https://user:pw@chatgpt.com/client.json",
    "https://chatgpt.com/client.json#x",
    "https://chatgpt.com/a/../client.json",
    "https://chatgpt.com/./client.json",
    "http://localhost:8080/mcp-client.json".replace("http:", "https:"), // our own host
  ])("does not treat %s as one", (id) => expect(isClientIdMetadataDocumentUrl(id)).toBe(false));
});

describe("document validation", () => {
  it("accepts ChatGPT's document as a public client and drops grants we don't serve", () => {
    const client = parse(CHATGPT_DOC);
    expect(client.client_id).toBe(CHATGPT_ID);
    expect(client.token_endpoint_auth_method).toBe("none");
    expect(client.client_secret).toBeUndefined();
    expect(client.redirect_uris).toEqual([CHATGPT_REDIRECT]);
    expect(client.grant_types).toEqual(["authorization_code", "refresh_token"]);
    expect(client.client_name).toBe("ChatGPT");
  });

  it("defaults to none when the document names no auth method", () => {
    const doc: Record<string, unknown> = { ...CHATGPT_DOC };
    delete doc.token_endpoint_auth_method;
    delete doc.token_endpoint_auth_methods_supported;
    expect(parse(doc).token_endpoint_auth_method).toBe("none");
  });

  it.each([
    ["a client_id that differs from the URL", { ...CHATGPT_DOC, client_id: "https://chatgpt.com/oauth/other.json" }],
    ["a client_id that only differs by normalisation", { ...CHATGPT_DOC, client_id: "https://chatgpt.com:443/oauth/client.json" }],
    ["a client secret", { ...CHATGPT_DOC, client_secret: "s3cret" }],
    ["shared-secret auth", { ...CHATGPT_DOC, token_endpoint_auth_methods_supported: ["client_secret_basic", "none"] }],
    ["no public-client option", { ...CHATGPT_DOC, token_endpoint_auth_methods_supported: ["private_key_jwt"] }],
    ["only unsupported grants", { ...CHATGPT_DOC, grant_types: ["client_credentials"] }],
    ["a blocked redirect URI", { ...CHATGPT_DOC, redirect_uris: ["javascript:alert(1)"] }],
    ["no redirect URIs", { ...CHATGPT_DOC, redirect_uris: [] }],
  ])("rejects %s", (_label, doc) => {
    expect(() => parse(doc)).toThrow();
  });

  it("rejects a body that isn't JSON", () => {
    expect(() => parseClientMetadataDocument(CHATGPT_ID, "<html>", isAllowedRedirectUri)).toThrow(/JSON/);
  });

  it("clamps the cache lifetime from Cache-Control", () => {
    expect(cacheSecondsFrom(undefined)).toBe(3600);
    expect(cacheSecondsFrom("public, max-age=600")).toBe(600);
    expect(cacheSecondsFrom("max-age=0")).toBe(60);
    expect(cacheSecondsFrom("max-age=99999999")).toBe(86400);
  });
});

describe("SSRF guard", () => {
  it.each(["8.8.8.8", "104.18.32.47", "2606:4700:4700::1111"])("allows public %s", (ip) =>
    expect(isPublicAddress(ip)).toBe(true),
  );
  it.each([
    "127.0.0.1",
    "10.1.2.3",
    "172.20.0.1",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "::1",
    "::",
    "fd00::1",
    "fe80::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:a9fe:a9fe",
    "not-an-ip",
  ])("blocks %s", (ip) => expect(isPublicAddress(ip)).toBe(false));
});

describe("connecting ChatGPT through its metadata document", () => {
  let app: express.Express;
  let learner: { id: string; email: string };

  beforeEach(() => {
    state.prisma = createFakePrisma();
    learner = state.prisma.user.seed({ email: "ada@example.com", name: "Ada", archived: false }) as any;
    state.sessionUser = { id: learner.id, email: learner.email };
    state.fetch.mockReset();
    state.fetch.mockResolvedValue({ body: JSON.stringify(CHATGPT_DOC), contentType: "application/json", cacheControl: undefined });
    clearClientMetadataDocumentCache();
    app = express();
    app.set("trust proxy", true);
    app.use(createMcpProtocolRouter());
    app.use(express.json());
    app.use("/api/v2/mcp", mcpApiRouter);
  });

  it("advertises CIMD support", async () => {
    const res = await request(app).get("/.well-known/oauth-authorization-server");
    expect(res.body.client_id_metadata_document_supported).toBe(true);
  });

  it("authorizes, consents and exchanges the code as a public client", async () => {
    const verifier = crypto.randomBytes(32).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    const authorize = await request(app).get("/oauth/mcp/authorize").query({
      response_type: "code",
      client_id: CHATGPT_ID,
      redirect_uri: CHATGPT_REDIRECT,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "st",
      scope: "profile:read quizzes:read",
      resource: "http://localhost:8080/mcp",
    });
    expect(authorize.status).toBe(302);
    const consentRequest = new URL(authorize.headers.location).searchParams.get("request")!;

    const consent = await request(app).post("/api/v2/mcp/consent").send({ request: consentRequest, decision: "approve" });
    expect(consent.status).toBe(200);
    const back = new URL(consent.body.redirectTo);
    expect(back.origin + back.pathname).toBe(CHATGPT_REDIRECT);

    const token = await request(app).post("/oauth/mcp/token").type("form").send({
      grant_type: "authorization_code",
      code: back.searchParams.get("code"),
      code_verifier: verifier,
      client_id: CHATGPT_ID,
      redirect_uri: CHATGPT_REDIRECT,
      resource: "http://localhost:8080/mcp",
    });
    expect(token.status).toBe(200);
    expect(token.body.access_token).toBeTruthy();
    expect(token.body.refresh_token).toBeTruthy();

    // Fetched once and cached across authorize, consent and token.
    expect(state.fetch).toHaveBeenCalledTimes(1);
    const row = state.prisma.mcpClient.rows[0];
    expect(row).toMatchObject({ clientId: CHATGPT_ID, clientName: "ChatGPT", tokenEndpointAuthMethod: "none", clientSecretEnc: null });
    expect(state.prisma.mcpGrant.rows[0]).toMatchObject({ clientId: CHATGPT_ID, clientName: "ChatGPT" });
  });

  it("refuses a redirect URI the document doesn't list", async () => {
    const res = await request(app).get("/oauth/mcp/authorize").query({
      response_type: "code",
      client_id: CHATGPT_ID,
      redirect_uri: "https://evil.example.com/cb",
      code_challenge: "x".repeat(43),
      code_challenge_method: "S256",
    });
    expect(res.status).toBe(400);
  });

  it("refuses a client whose document is invalid, and doesn't cache it", async () => {
    state.fetch.mockResolvedValue({ body: JSON.stringify({ ...CHATGPT_DOC, client_id: "https://attacker.example/x" }) });
    expect(await getMcpClient(CHATGPT_ID)).toBeUndefined();
    expect(await getMcpClient(CHATGPT_ID)).toBeUndefined();
    expect(state.fetch).toHaveBeenCalledTimes(2);
    expect(state.prisma.mcpClient.rows).toHaveLength(0);
  });

  it("keeps serving the last good copy when a refetch fails transiently", async () => {
    expect((await getMcpClient(CHATGPT_ID))?.client_name).toBe("ChatGPT");
    clearClientMetadataDocumentCache();
    state.fetch.mockRejectedValue(new SafeFetchError("HTTP 503", true));
    expect((await getMcpClient(CHATGPT_ID))?.redirect_uris).toEqual([CHATGPT_REDIRECT]);
  });

  it("drops the client when a refetch fails permanently", async () => {
    await getMcpClient(CHATGPT_ID);
    clearClientMetadataDocumentCache();
    state.fetch.mockRejectedValue(new SafeFetchError("HTTP 404", false));
    expect(await getMcpClient(CHATGPT_ID)).toBeUndefined();
  });

  it("leaves dynamically registered clients on the database path", async () => {
    const reg = await request(app)
      .post("/oauth/mcp/register")
      .send({ client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"], token_endpoint_auth_method: "none" });
    expect(reg.status).toBe(201);
    expect((await getMcpClient(reg.body.client_id))?.client_name).toBe("Claude");
    expect(state.fetch).not.toHaveBeenCalled();
  });
});
