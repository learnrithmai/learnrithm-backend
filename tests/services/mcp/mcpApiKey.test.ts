/**
 * Personal API key (MCP apps without OAuth): created from Connected AI,
 * read-only, one at a time, revocable, and accepted by /mcp as a bearer token.
 */
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakePrisma, type FakePrisma } from "./fakePrisma";

const state = vi.hoisted(() => ({ prisma: undefined as unknown as FakePrisma, sessionUser: { id: "", email: "" } }));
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

import { buildMcpApp, callTool, rpc } from "./harness";

let app: ReturnType<typeof buildMcpApp>;
let learnerId: string;

beforeEach(() => {
  state.prisma = createFakePrisma();
  const learner = state.prisma.user.seed({ email: "ada@example.com", name: "Ada" });
  learnerId = learner.id;
  state.sessionUser = { id: learner.id, email: learner.email };
  app = buildMcpApp();
});

const createKey = () => request(app).post("/api/v2/mcp/api-keys").send({});

describe("personal API key", () => {
  it("is created once, stored only as a hash, and works as a read-only bearer token on /mcp", async () => {
    const res = await createKey();
    expect(res.status).toBe(201);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body.key).toMatch(/^lrn_mcp_key_[A-Za-z0-9_-]{43}$/);
    expect(res.body.scopes).toEqual(["profile:read", "progress:read", "courses:read", "quizzes:read", "content:read"]);
    expect(JSON.stringify(state.prisma.mcpGrant.rows)).not.toContain(res.body.key);

    const list = await rpc(app, res.body.key, "tools/list");
    expect(list.status).toBe(200);
    state.prisma.quizResult.seed({ userId: learnerId, topic: "Fractions", score: 3, totalQuestions: 4, accuracy: 75, timeSpent: 60 });
    const quizzes = await callTool(app, res.body.key, "get_recent_quizzes");
    expect(quizzes.structuredContent.quizzes).toHaveLength(1);

    const write = await callTool(app, res.body.key, "log_study_session", { minutes: 10 });
    expect(write.isError).toBe(true);
    expect(write.content[0].text).toContain('"progress:write"');
  });

  it("replaces the previous key: only the newest one works", async () => {
    const first = (await createKey()).body.key;
    const second = (await createKey()).body.key;
    expect((await rpc(app, first, "tools/list")).status).toBe(401);
    expect((await rpc(app, second, "tools/list")).status).toBe(200);
  });

  it("shows on Connected AI as an API key and is revoked from there", async () => {
    const { key, id } = (await createKey()).body;
    const list = await request(app).get("/api/v2/mcp/grants");
    expect(list.body.grants).toEqual([
      expect.objectContaining({ id, kind: "api_key", clientName: "Personal API key", expiresAt: expect.any(String) }),
    ]);
    expect((await request(app).delete(`/api/v2/mcp/grants/${id}`)).status).toBe(200);
    expect((await rpc(app, key, "tools/list")).status).toBe(401);
  });

  it("can't be used at the OAuth token endpoint", async () => {
    await createKey();
    const grant = state.prisma.mcpGrant.rows[0];
    const res = await request(app).post("/oauth/mcp/token").type("form").send({
      grant_type: "refresh_token",
      refresh_token: "lrn_mcp_rt_anything",
      client_id: grant.clientId,
    });
    // The SDK answers an unknown client with 400 invalid_client.
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_client");
  });
});
