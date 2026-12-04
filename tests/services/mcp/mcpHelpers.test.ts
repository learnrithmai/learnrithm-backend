import { describe, expect, it } from "vitest";
import { isAllowedRedirectUri, sanitizeClientName } from "@/services/mcp/clientsStore";
import { decryptClientSecret, encryptClientSecret, generateMcpToken, hashMcpToken, signConsentRequest, verifyConsentRequest } from "@/services/mcp/crypto";
import { assertOurResource, resolveRequestedScopes } from "@/services/mcp/oauthProvider";
import { clientSlug, percent, toNumber, toPlainText } from "@/services/mcp/tools/shared";
import { recommendedDifficulty } from "@/services/mcp/tools/learner";
import { bandForMastery } from "@/services/mcp/tools/content";

describe("redirect URI policy", () => {
  it.each([
    ["https://claude.ai/api/mcp/auth_callback", true],
    ["https://chatgpt.com/connector_platform_oauth_redirect", true],
    ["http://localhost:7777/oauth/callback", true],
    ["http://127.0.0.1:53682/", true],
    ["cursor://anysphere.cursor-retrieval/oauth/callback", true],
    ["http://example.com/cb", false],
    ["javascript:alert(1)", false],
    ["data:text/html,hi", false],
    ["https://example.com/cb#x", false],
    ["not a url", false],
  ])("%s → %s", (uri, allowed) => {
    expect(isAllowedRedirectUri(uri)).toBe(allowed);
  });

  it("strips markup and control characters from client names", () => {
    expect(sanitizeClientName("<b>Claude</b>\u0007")).toBe("bClaude/b");
    expect(sanitizeClientName("   ")).toBeUndefined();
    expect(sanitizeClientName(42)).toBeUndefined();
  });
});

describe("crypto", () => {
  it("makes prefixed, unique tokens and stable hashes", () => {
    const a = generateMcpToken("access");
    expect(a).toMatch(/^lrn_mcp_at_[A-Za-z0-9_-]{43}$/);
    expect(generateMcpToken("access")).not.toBe(a);
    expect(hashMcpToken(a)).toBe(hashMcpToken(a));
    expect(hashMcpToken(a)).toMatch(/^[a-f0-9]{64}$/);
  });

  it("round-trips client secrets and fails closed on tampering", () => {
    const sealed = encryptClientSecret("s3cret");
    expect(decryptClientSecret(sealed)).toBe("s3cret");
    const [v, iv, tag, ct] = sealed.split(".");
    const flipped = ct[0] === "A" ? `B${ct.slice(1)}` : `A${ct.slice(1)}`;
    expect(decryptClientSecret([v, iv, tag, flipped].join("."))).toBeUndefined();
    expect(decryptClientSecret("garbage")).toBeUndefined();
  });

  it("signs consent requests that only this server can read back", () => {
    const token = signConsentRequest({ clientId: "c", redirectUri: "https://x.example/cb", scopes: ["profile:read"], codeChallenge: "abc" });
    expect(verifyConsentRequest(token)).toMatchObject({ clientId: "c", scopes: ["profile:read"] });
    expect(() => verifyConsentRequest(`${token.slice(0, -2)}xx`)).toThrow();
  });
});

describe("scopes and resource", () => {
  it("defaults to every served scope, reads and syncs", () => {
    expect(resolveRequestedScopes([])).toEqual([
      "profile:read",
      "progress:read",
      "courses:read",
      "quizzes:read",
      "content:read",
      "progress:write",
      "quizzes:write",
      "courses:write",
      "courses:create",
    ]);
  });

  it("drops known scopes that aren't served yet, rejects unknown ones", () => {
    expect(resolveRequestedScopes(["profile:read", "content:write", "profile:read"])).toEqual(["profile:read"]);
    expect(() => resolveRequestedScopes(["content:write"])).toThrow(/available/);
    expect(() => resolveRequestedScopes(["openid"])).toThrow(/Unknown scope/);
  });

  it("only issues tokens for this server's /mcp resource", () => {
    expect(() => assertOurResource("http://localhost:8080/mcp")).not.toThrow();
    expect(() => assertOurResource("http://localhost:8080/mcp/")).not.toThrow();
    expect(() => assertOurResource(undefined)).not.toThrow();
    expect(() => assertOurResource("https://evil.example/mcp")).toThrow();
  });
});

describe("tool helpers", () => {
  it("normalises stored numbers", () => {
    expect(toNumber(BigInt(42))).toBe(42);
    expect(toNumber({ $numberLong: "7" })).toBe(7);
    expect(toNumber("x")).toBe(0);
    expect(percent(0.734)).toBe(73.4);
    expect(percent(73.4)).toBe(73.4);
  });

  it("turns lesson HTML into plain text and caps it", () => {
    const { text } = toPlainText("<h2>Limits</h2><script>steal()</script><p>A&nbsp;limit &amp; more</p>");
    expect(text).toBe("Limits\nA limit & more");
    const long = toPlainText(`<p>${"a".repeat(50)}</p>`, 10);
    expect(long).toEqual({ text: "aaaaaaaaaa…", truncated: true });
  });

  it("maps chatbot names to utm sources", () => {
    expect(clientSlug("Claude")).toBe("claude");
    expect(clientSlug("ChatGPT Connector")).toBe("chatgpt");
    expect(clientSlug("Gemini CLI MCP Client")).toBe("gemini");
    expect(clientSlug(null)).toBe("other");
  });

  it("pitches difficulty from mastery", () => {
    expect(recommendedDifficulty(null)).toBe("standard");
    expect(recommendedDifficulty(0.2)).toBe("foundation");
    expect(recommendedDifficulty(0.95)).toBe("challenge");
    expect(bandForMastery(0.3)).toBe("low");
    expect(bandForMastery(0.6)).toBe("mid");
    expect(bandForMastery(0.85)).toBe("high");
  });
});
