import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import {
  buildProviderToken, buildPayload, buildHeaders, readApnsConfig, sendLiveActivityPush,
  __setHttp2ConnectForTests, APNS_HOST_SANDBOX, APNS_HOST_PRODUCTION,
} from "@/services/notifications/apnsLiveActivity";

const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const TOKEN = "ab".repeat(32);

function fakeConnect(status: number, body = "") {
  const calls: { host: string; headers: any; body: string }[] = [];
  const connect = vi.fn((host: string) => {
    const session: any = new EventEmitter();
    session.closed = false; session.destroyed = false; session.close = vi.fn(); session.unref = vi.fn();
    session.request = (headers: any) => {
      const req: any = new EventEmitter();
      req.setTimeout = vi.fn(); req.setEncoding = vi.fn(); req.close = vi.fn();
      req.end = (b: string) => {
        calls.push({ host, headers, body: b });
        setImmediate(() => {
          req.emit("response", { ":status": status });
          if (body) req.emit("data", body);
          req.emit("end");
        });
      };
      return req;
    };
    return session;
  });
  return { connect, calls };
}

const ENV_KEYS = ["APNS_KEY_ID", "APNS_TEAM_ID", "APNS_PRIVATE_KEY", "APNS_BUNDLE_ID", "APNS_ENV"];
function setEnv() {
  process.env.APNS_KEY_ID = "KEY123";
  process.env.APNS_TEAM_ID = "TEAM456";
  process.env.APNS_PRIVATE_KEY = pem.replace(/\n/g, "\\n");
  process.env.APNS_BUNDLE_ID = "com.example.app";
  process.env.APNS_ENV = "development";
}

beforeEach(() => { for (const k of ENV_KEYS) delete process.env[k]; });
afterEach(() => { __setHttp2ConnectForTests(null); for (const k of ENV_KEYS) delete process.env[k]; });

describe("provider token", () => {
  it("is an ES256 JWT with kid/iss/iat and a verifiable raw signature", () => {
    const jwt = buildProviderToken({ keyId: "KEY123", teamId: "TEAM456", privateKey: pem }, 1_700_000_000_000);
    const [h, c, s] = jwt.split(".");
    expect(JSON.parse(Buffer.from(h, "base64url").toString())).toEqual({ alg: "ES256", kid: "KEY123" });
    expect(JSON.parse(Buffer.from(c, "base64url").toString())).toEqual({ iss: "TEAM456", iat: 1_700_000_000 });
    const sig = Buffer.from(s, "base64url");
    expect(sig.length).toBe(64);
    expect(crypto.verify("sha256", Buffer.from(`${h}.${c}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, sig)).toBe(true);
  });
});

describe("config", () => {
  it("returns null when any var is missing and picks the sandbox host for development", () => {
    expect(readApnsConfig({} as NodeJS.ProcessEnv)).toBeNull();
    setEnv();
    expect(readApnsConfig()?.host).toBe(APNS_HOST_SANDBOX);
    process.env.APNS_ENV = "production";
    expect(readApnsConfig()?.host).toBe(APNS_HOST_PRODUCTION);
    expect(readApnsConfig()?.privateKey).toContain("\n");
  });
});

describe("payload + headers", () => {
  it("builds liveactivity headers and aps payload", () => {
    const push = { pushToken: TOKEN, event: "end" as const, contentState: { progress: 1 }, dismissalDate: 99, alert: { title: "t", body: "b" } };
    expect(buildPayload(push, 5000)).toEqual({ aps: { timestamp: 5, event: "end", "content-state": { progress: 1 }, "dismissal-date": 99, alert: { title: "t", body: "b" } } });
    const h = buildHeaders({ keyId: "k", teamId: "t", privateKey: pem, bundleId: "com.example.app", host: "" }, push, "JWT");
    expect(h).toMatchObject({
      ":method": "POST", ":path": `/3/device/${TOKEN}`, authorization: "bearer JWT",
      "apns-push-type": "liveactivity", "apns-topic": "com.example.app.push-type.liveactivity",
    });
    expect(buildPayload({ ...push, event: "update" }).aps).not.toHaveProperty("dismissal-date");
  });
});

describe("sendLiveActivityPush", () => {
  it("no-ops without config and never connects", async () => {
    const { connect } = fakeConnect(200);
    __setHttp2ConnectForTests(connect as any);
    const r = await sendLiveActivityPush({ pushToken: TOKEN, event: "update", contentState: {} });
    expect(r).toMatchObject({ ok: false, skipped: true });
    expect(connect).not.toHaveBeenCalled();
  });

  it("sends to the sandbox host with the right headers and body", async () => {
    setEnv();
    const { connect, calls } = fakeConnect(200);
    __setHttp2ConnectForTests(connect as any);
    const r = await sendLiveActivityPush({ pushToken: TOKEN, event: "update", contentState: { progress: 0.5, stage: "x", title: "T" } });
    expect(r.ok).toBe(true);
    expect(calls[0].host).toBe(APNS_HOST_SANDBOX);
    expect(calls[0].headers["apns-push-type"]).toBe("liveactivity");
    expect(calls[0].headers.authorization).toMatch(/^bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    expect(JSON.parse(calls[0].body).aps).toMatchObject({ event: "update", "content-state": { progress: 0.5 } });
  });

  it("flags invalid tokens on 410 and does not throw on errors", async () => {
    setEnv();
    const { connect } = fakeConnect(410, JSON.stringify({ reason: "Unregistered" }));
    __setHttp2ConnectForTests(connect as any);
    const r = await sendLiveActivityPush({ pushToken: TOKEN, event: "update", contentState: {} });
    expect(r).toMatchObject({ ok: false, status: 410, reason: "Unregistered", tokenInvalid: true });

    __setHttp2ConnectForTests((() => { throw new Error("boom"); }) as any);
    setEnv();
    await expect(sendLiveActivityPush({ pushToken: TOKEN, event: "update", contentState: {} })).resolves.toMatchObject({ ok: false, reason: "boom" });
  });
});
