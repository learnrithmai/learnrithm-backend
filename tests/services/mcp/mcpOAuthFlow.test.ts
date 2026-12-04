/**
 * End-to-end MCP connector flow over HTTP, the way Claude/ChatGPT drive it:
 * discovery → dynamic registration → /authorize → learner consent (web app)
 * → token exchange with PKCE → MCP tool calls → refresh rotation → revoke.
 * Prisma is an in-memory fake (./fakePrisma) so grant state is real.
 */
import crypto from "node:crypto";
import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakePrisma, type FakePrisma } from "./fakePrisma";
import { createMcpProtocolRouter } from "@/routes/mcp";
import mcpApiRouter from "@/routes/api/v2/mcp";
import { revokeAllGrantsForUser } from "@/services/mcp/grantService";

const state = vi.hoisted(() => ({ prisma: undefined as unknown as FakePrisma, sessionUser: { id: "", email: "" } }));

vi.mock("@/config/db/prisma", () => {
  const proxy = new Proxy({}, { get: (_target, key) => (state.prisma as any)[key] });
  return { default: proxy, prisma: proxy };
});

// The web app's session auth — the learner on app.learnrithm.com.
vi.mock("@/middleware/auth/frontendSessionAuth", () => ({
  default: (req: any, _res: any, next: any) => {
    req.user = { ...state.sessionUser };
    next();
  },
}));

const REDIRECT_URI = "https://claude.ai/api/mcp/auth_callback";
const MCP_ACCEPT = "application/json, text/event-stream";

function buildApp() {
  const app = express();
  app.set("trust proxy", true);
  app.use(createMcpProtocolRouter());
  app.use(express.json());
  app.use("/api/v2/mcp", mcpApiRouter);
  return app;
}

function pkce() {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

let app: express.Express;
let learner: { id: string; email: string };

beforeEach(() => {
  state.prisma = createFakePrisma();
  learner = state.prisma.user.seed({ email: "ada@example.com", name: "Ada", archived: false }) as any;
  state.sessionUser = { id: learner.id, email: learner.email };
  app = buildApp();
});

async function registerClient(body: Record<string, unknown> = {}) {
  return request(app)
    .post("/oauth/mcp/register")
    .send({ client_name: "Claude", redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: "none", ...body });
}

/** Runs the whole connect flow and returns the tokens plus the pieces tests poke at. */
async function connect(scope = "profile:read quizzes:read") {
  const registration = await registerClient();
  const clientId: string = registration.body.client_id;
  const { verifier, challenge } = pkce();

  const authorize = await request(app).get("/oauth/mcp/authorize").query({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "xyz",
    scope,
    resource: "http://localhost:8080/mcp",
  });
  expect(authorize.status).toBe(302);
  const consentRequest = new URL(authorize.headers.location).searchParams.get("request")!;

  const consent = await request(app).post("/api/v2/mcp/consent").send({ request: consentRequest, decision: "approve" });
  expect(consent.status).toBe(200);
  const back = new URL(consent.body.redirectTo);
  const code = back.searchParams.get("code")!;

  const token = await request(app).post("/oauth/mcp/token").type("form").send({
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
  });
  return { clientId, code, verifier, back, consentRequest, token };
}

function rpc(accessToken: string, method: string, params: Record<string, unknown> = {}, id = 1) {
  return request(app)
    .post("/mcp")
    .set("Authorization", `Bearer ${accessToken}`)
    .set("Accept", MCP_ACCEPT)
    .send({ jsonrpc: "2.0", id, method, params });
}

describe("MCP discovery", () => {
  it("advertises the protected resource and its authorization server", async () => {
    const resource = await request(app).get("/.well-known/oauth-protected-resource/mcp");
    expect(resource.status).toBe(200);
    expect(resource.body.resource).toBe("http://localhost:8080/mcp");
    expect(resource.body.authorization_servers).toEqual(["http://localhost:8080"]);

    const server = await request(app).get("/.well-known/oauth-authorization-server");
    expect(server.status).toBe(200);
    expect(server.body.token_endpoint).toBe("http://localhost:8080/oauth/mcp/token");
    expect(server.body.registration_endpoint).toBe("http://localhost:8080/oauth/mcp/register");
    expect(server.body.code_challenge_methods_supported).toEqual(["S256"]);
    expect(server.body.token_endpoint_auth_methods_supported).toEqual(["client_secret_basic", "client_secret_post", "none"]);
    expect(server.body.scopes_supported).toContain("quizzes:write");
    expect(server.body.scopes_supported).toContain("courses:create");
  });

  it("answers an unauthenticated /mcp call with 401 pointing at the metadata", async () => {
    const res = await request(app).post("/mcp").set("Accept", MCP_ACCEPT).send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(res.status).toBe(401);
    expect(res.headers["www-authenticate"]).toContain(
      'resource_metadata="http://localhost:8080/.well-known/oauth-protected-resource/mcp"',
    );
  });

  it("rejects GET /mcp (stateless server)", async () => {
    expect((await request(app).get("/mcp")).status).toBe(405);
  });
});

describe("dynamic client registration", () => {
  it("registers a public client", async () => {
    const res = await registerClient();
    expect(res.status).toBe(201);
    expect(res.body.client_id).toBeTruthy();
    expect(res.body.client_secret).toBeUndefined();
    expect(state.prisma.mcpClient.rows).toHaveLength(1);
  });

  it("stores confidential client secrets encrypted and authenticates with them", async () => {
    const res = await registerClient({ token_endpoint_auth_method: "client_secret_post" });
    expect(res.status).toBe(201);
    expect(res.body.client_secret).toMatch(/^[a-f0-9]{64}$/);
    const stored = state.prisma.mcpClient.rows[0];
    expect(stored.clientSecretEnc).toBeTruthy();
    expect(stored.clientSecretEnc).not.toContain(res.body.client_secret);
    expect(res.body.client_secret_expires_at).toBe(0);
  });

  it.each(["javascript:alert(1)", "http://evil.example.com/cb", "https://ok.example.com/cb#frag"])(
    "refuses redirect URI %s",
    async (uri) => {
      const res = await registerClient({ redirect_uris: [uri] });
      expect(res.status).toBe(400);
      expect(state.prisma.mcpClient.rows).toHaveLength(0);
    },
  );
});

describe("HTTP Basic client authentication (how ChatGPT authenticates)", () => {
  const basic = (id: string, secret: string) =>
    `Basic ${Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString("base64")}`;

  async function approvedCode(clientId: string) {
    const { verifier, challenge } = pkce();
    const authorize = await request(app).get("/oauth/mcp/authorize").query({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "s",
      scope: "profile:read",
      resource: "http://localhost:8080/mcp",
    });
    const consentRequest = new URL(authorize.headers.location).searchParams.get("request")!;
    const consent = await request(app).post("/api/v2/mcp/consent").send({ request: consentRequest, decision: "approve" });
    return { code: new URL(consent.body.redirectTo).searchParams.get("code")!, verifier };
  }

  async function chatGptClient() {
    const reg = await registerClient({ client_name: "ChatGPT", token_endpoint_auth_method: "client_secret_basic" });
    expect(reg.status).toBe(201);
    return { id: reg.body.client_id as string, secret: reg.body.client_secret as string };
  }

  it("exchanges a code, refreshes and revokes with the secret in the Authorization header", async () => {
    const client = await chatGptClient();
    const { code, verifier } = await approvedCode(client.id);

    const token = await request(app)
      .post("/oauth/mcp/token")
      .set("Authorization", basic(client.id, client.secret))
      .type("form")
      .send({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: REDIRECT_URI, resource: "http://localhost:8080/mcp" });
    expect(token.status).toBe(200);
    expect(token.body.access_token).toBeTruthy();
    expect((await rpc(token.body.access_token, "tools/list")).status).toBe(200);

    const refreshed = await request(app)
      .post("/oauth/mcp/token")
      .set("Authorization", basic(client.id, client.secret))
      .type("form")
      .send({ grant_type: "refresh_token", refresh_token: token.body.refresh_token });
    expect(refreshed.status).toBe(200);

    const revoked = await request(app)
      .post("/oauth/mcp/revoke")
      .set("Authorization", basic(client.id, client.secret))
      .type("form")
      .send({ token: refreshed.body.refresh_token });
    expect(revoked.status).toBe(200);
  });

  it("accepts client_id repeated in the body when it matches", async () => {
    const client = await chatGptClient();
    const { code, verifier } = await approvedCode(client.id);
    const token = await request(app)
      .post("/oauth/mcp/token")
      .set("Authorization", basic(client.id, client.secret))
      .type("form")
      .send({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: REDIRECT_URI, client_id: client.id });
    expect(token.status).toBe(200);
  });

  it("refuses a wrong secret", async () => {
    const client = await chatGptClient();
    const { code, verifier } = await approvedCode(client.id);
    const res = await request(app)
      .post("/oauth/mcp/token")
      .set("Authorization", basic(client.id, "not-the-secret"))
      .type("form")
      .send({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: REDIRECT_URI });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_client");
  });

  it.each([
    ["malformed credentials", "Basic !!!", {}],
    ["two authentication methods at once", "BASIC_OK", { client_secret: "x" }],
    ["a body client_id naming another client", "BASIC_OK", { client_id: "someone-else" }],
  ])("refuses %s", async (_label, header, extraBody) => {
    const client = await chatGptClient();
    const res = await request(app)
      .post("/oauth/mcp/token")
      .set("Authorization", header === "BASIC_OK" ? basic(client.id, client.secret) : header)
      .type("form")
      .send({ grant_type: "refresh_token", refresh_token: "whatever", ...extraBody });
    expect(res.status).toBe(401);
    expect(res.body.error).toBe("invalid_client");
    expect(res.headers["www-authenticate"]).toContain("Basic");
  });

  it("leaves client_secret_post clients unaffected", async () => {
    const reg = await registerClient({ token_endpoint_auth_method: "client_secret_post" });
    const { code, verifier } = await approvedCode(reg.body.client_id);
    const token = await request(app).post("/oauth/mcp/token").type("form").send({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT_URI,
      client_id: reg.body.client_id,
      client_secret: reg.body.client_secret,
    });
    expect(token.status).toBe(200);
  });
});

describe("authorization + consent", () => {
  it("sends the learner to the web app consent page with a signed request", async () => {
    const registration = await registerClient();
    const res = await request(app).get("/oauth/mcp/authorize").query({
      response_type: "code",
      client_id: registration.body.client_id,
      redirect_uri: REDIRECT_URI,
      code_challenge: pkce().challenge,
      code_challenge_method: "S256",
      scope: "profile:read courses:create content:write",
    });
    expect(res.status).toBe(302);
    const location = new URL(res.headers.location);
    expect(location.origin + location.pathname).toBe("https://app.learnrithm.com/oauth/consent");

    const details = await request(app).get("/api/v2/mcp/consent").query({ request: location.searchParams.get("request") });
    expect(details.status).toBe(200);
    expect(details.body.client.name).toBe("Claude");
    expect(details.body.client.redirectHost).toBe("claude.ai");
    // content:write isn't served, so it was dropped rather than shown; courses:create is, with its own wording.
    expect(details.body.scopes.map((s: any) => s.scope)).toEqual(["profile:read", "courses:create"]);
    expect(details.body.scopes[1].description).toMatch(/course allowance/);
  });

  it("rejects unknown scopes back to the client", async () => {
    const registration = await registerClient();
    const res = await request(app).get("/oauth/mcp/authorize").query({
      response_type: "code",
      client_id: registration.body.client_id,
      redirect_uri: REDIRECT_URI,
      code_challenge: pkce().challenge,
      code_challenge_method: "S256",
      scope: "admin:everything",
    });
    expect(res.status).toBe(302);
    expect(new URL(res.headers.location).searchParams.get("error")).toBe("invalid_scope");
  });

  it("refuses a tampered consent request", async () => {
    const res = await request(app).post("/api/v2/mcp/consent").send({ request: "x".repeat(40), decision: "approve" });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("MCP_CONSENT_REQUEST_INVALID");
  });

  it("returns access_denied to the chatbot when the learner declines", async () => {
    const registration = await registerClient();
    const authorize = await request(app).get("/oauth/mcp/authorize").query({
      response_type: "code",
      client_id: registration.body.client_id,
      redirect_uri: REDIRECT_URI,
      code_challenge: pkce().challenge,
      code_challenge_method: "S256",
      state: "s1",
    });
    const consentRequest = new URL(authorize.headers.location).searchParams.get("request");
    const res = await request(app).post("/api/v2/mcp/consent").send({ request: consentRequest, decision: "deny" });
    const back = new URL(res.body.redirectTo);
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("state")).toBe("s1");
    expect(state.prisma.mcpGrant.rows).toHaveLength(0);
  });
});

describe("token exchange", () => {
  it("issues opaque tokens for a valid code + PKCE verifier, stored only as hashes", async () => {
    const { token, back } = await connect();
    expect(back.searchParams.get("state")).toBe("xyz");
    expect(token.status).toBe(200);
    expect(token.body.access_token).toMatch(/^lrn_mcp_at_/);
    expect(token.body.refresh_token).toMatch(/^lrn_mcp_rt_/);
    expect(token.body.expires_in).toBe(3600);
    expect(token.body.scope).toBe("profile:read quizzes:read");
    const grant = state.prisma.mcpGrant.rows[0];
    expect(JSON.stringify(grant)).not.toContain(token.body.access_token);
    expect(grant.codeHash).toBeNull();
  });

  it("refuses to redeem a code twice", async () => {
    const { clientId, code, verifier } = await connect();
    const replay = await request(app).post("/oauth/mcp/token").type("form").send({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
    });
    expect(replay.status).toBe(400);
    expect(replay.body.error).toBe("invalid_grant");
  });

  it("refuses a wrong PKCE verifier", async () => {
    const registration = await registerClient();
    const { challenge } = pkce();
    const authorize = await request(app).get("/oauth/mcp/authorize").query({
      response_type: "code",
      client_id: registration.body.client_id,
      redirect_uri: REDIRECT_URI,
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    const consentRequest = new URL(authorize.headers.location).searchParams.get("request");
    const consent = await request(app).post("/api/v2/mcp/consent").send({ request: consentRequest, decision: "approve" });
    const code = new URL(consent.body.redirectTo).searchParams.get("code");
    const res = await request(app).post("/oauth/mcp/token").type("form").send({
      grant_type: "authorization_code",
      code,
      code_verifier: pkce().verifier,
      client_id: registration.body.client_id,
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_grant");
  });
});

describe("MCP tools", () => {
  it("initializes and lists the 13 read tools and 5 write tools", async () => {
    const { token } = await connect();
    const init = await rpc(token.body.access_token, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "vitest", version: "1.0.0" },
    });
    expect(init.status).toBe(200);
    expect(init.body.result.serverInfo.name).toBe("learnrithm");
    expect(init.body.result.instructions).toContain("get_learner_snapshot");

    const list = await rpc(token.body.access_token, "tools/list", {}, 2);
    const names = list.body.result.tools.map((tool: any) => tool.name).sort();
    expect(names).toEqual([
      "get_course_position",
      "get_learner_snapshot",
      "get_learning_profile",
      "get_practice_questions",
      "get_progress",
      "get_recent_quizzes",
      "get_topic_lesson",
      "get_topic_mastery",
      "get_weak_concepts",
      "list_my_courses",
      "search_learnrithm_content",
      "start_new_course",
      "get_course_status",
    ]
      .concat(["check_in_streak", "complete_topic", "log_study_session", "submit_quiz_answers", "create_course"])
      .sort());
    const writes = ["check_in_streak", "complete_topic", "log_study_session", "submit_quiz_answers", "create_course"];
    for (const tool of list.body.result.tools as any[]) {
      expect(tool.annotations?.readOnlyHint).toBe(!writes.includes(tool.name));
    }
  });

  it("returns only the token owner's quiz results", async () => {
    const other = state.prisma.user.seed({ email: "eve@example.com", name: "Eve" });
    state.prisma.quizResult.seed({ userId: learner.id, topic: "Derivatives", score: 7, totalQuestions: 10, accuracy: 70, timeSpent: 300 });
    state.prisma.quizResult.seed({ userId: other.id, topic: "Secret topic", score: 1, totalQuestions: 10, accuracy: 10, timeSpent: 60 });
    const { token } = await connect();

    const res = await rpc(token.body.access_token, "tools/call", { name: "get_recent_quizzes", arguments: {} });
    expect(res.status).toBe(200);
    const data = res.body.result.structuredContent;
    expect(data.quizzes).toHaveLength(1);
    expect(data.quizzes[0]).toMatchObject({ topic: "Derivatives", accuracyPercent: 70, timeSpentSeconds: 300 });
    expect(data.quizzes[0].viewUrl).toContain(`https://app.learnrithm.com/dashboard/quiz/result/${data.quizzes[0].id}?`);
    expect(data.quizzes[0].viewUrl).toContain("utm_source=claude");
    expect(state.prisma.auditLog.rows.some((row) => row.action === "mcp_tool_call" && row.entityId === "get_recent_quizzes")).toBe(true);
  });

  it("summarises mastery from ConceptMastery", async () => {
    for (const mastery of [0.2, 0.3, 0.9]) {
      state.prisma.conceptMastery.seed({
        userId: learner.id,
        conceptId: crypto.randomBytes(12).toString("hex"),
        subject: "Mathematics",
        topic: "Calculus",
        mastery,
        confidence: 0.8,
        attempts: 6,
        correct: 3,
        trend: "stable",
        lastPracticed: new Date(),
      });
    }
    const { token } = await connect();
    const res = await rpc(token.body.access_token, "tools/call", { name: "get_learning_profile", arguments: {} });
    const data = res.body.result.structuredContent;
    expect(data).toMatchObject({ conceptsTracked: 3, averageMastery: 0.47, learningState: "struggling", mastered: 1, struggling: 2 });
    expect(data.subjects[0]).toMatchObject({ subject: "Mathematics", concepts: 3, accuracyPercent: 50 });
    expect(data.profileConfidence).toBe(0.48);
  });

  it("refuses a tool whose scope the learner didn't grant", async () => {
    const { token } = await connect("profile:read");
    const res = await rpc(token.body.access_token, "tools/call", { name: "get_progress", arguments: {} });
    expect(res.body.result.isError).toBe(true);
    expect(res.body.result.content[0].text).toContain('"progress:read"');
  });

  it("stops working once the learner's account is archived", async () => {
    const { token } = await connect();
    state.prisma.user.rows[0].archived = true;
    expect((await rpc(token.body.access_token, "tools/list")).status).toBe(401);
  });
});

describe("refresh, revoke and Connected AI", () => {
  it("rotates refresh tokens and revokes the grant when an old one is replayed", async () => {
    const { clientId, token } = await connect();
    const first = await request(app).post("/oauth/mcp/token").type("form").send({
      grant_type: "refresh_token",
      refresh_token: token.body.refresh_token,
      client_id: clientId,
    });
    expect(first.status).toBe(200);
    expect(first.body.refresh_token).not.toBe(token.body.refresh_token);
    expect((await rpc(token.body.access_token, "tools/list")).status).toBe(401);
    expect((await rpc(first.body.access_token, "tools/list")).status).toBe(200);

    const replay = await request(app).post("/oauth/mcp/token").type("form").send({
      grant_type: "refresh_token",
      refresh_token: token.body.refresh_token,
      client_id: clientId,
    });
    expect(replay.status).toBe(400);
    expect(state.prisma.mcpGrant.rows[0].revokedReason).toBe("refresh_token_reuse");
    expect((await rpc(first.body.access_token, "tools/list")).status).toBe(401);
  });

  it("refuses to widen scopes on refresh without burning the refresh token", async () => {
    const { clientId, token } = await connect("profile:read");
    const widen = await request(app).post("/oauth/mcp/token").type("form").send({
      grant_type: "refresh_token",
      refresh_token: token.body.refresh_token,
      client_id: clientId,
      scope: "profile:read quizzes:read",
    });
    expect(widen.status).toBe(400);
    expect(widen.body.error).toBe("invalid_scope");
    const retry = await request(app).post("/oauth/mcp/token").type("form").send({
      grant_type: "refresh_token",
      refresh_token: token.body.refresh_token,
      client_id: clientId,
    });
    expect(retry.status).toBe(200);
  });

  it("lists the connection on Connected AI and disconnects it immediately", async () => {
    const { token } = await connect();
    const list = await request(app).get("/api/v2/mcp/grants");
    expect(list.body.grants).toHaveLength(1);
    expect(list.body.grants[0]).toMatchObject({ clientName: "Claude", scopes: ["profile:read", "quizzes:read"] });

    const revoke = await request(app).delete(`/api/v2/mcp/grants/${list.body.grants[0].id}`);
    expect(revoke.status).toBe(200);
    expect((await rpc(token.body.access_token, "tools/list")).status).toBe(401);
    expect((await request(app).get("/api/v2/mcp/grants")).body.grants).toHaveLength(0);
  });

  it("does not let one learner disconnect another learner's chatbot", async () => {
    await connect();
    const grantId = state.prisma.mcpGrant.rows[0].id;
    const other = state.prisma.user.seed({ email: "eve@example.com", name: "Eve" });
    state.sessionUser = { id: other.id, email: other.email };
    expect((await request(app).delete(`/api/v2/mcp/grants/${grantId}`)).status).toBe(404);
    expect(state.prisma.mcpGrant.rows[0].revokedAt).toBeFalsy();
  });

  it("revokes every grant when the learner's password changes", async () => {
    const { token } = await connect();
    expect(await revokeAllGrantsForUser(learner.id, "password_changed")).toBe(1);
    expect((await rpc(token.body.access_token, "tools/list")).status).toBe(401);
  });
});
