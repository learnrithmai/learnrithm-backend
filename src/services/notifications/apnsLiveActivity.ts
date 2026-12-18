/**
 * Direct APNs sender for iOS Live Activity remote updates.
 *
 * Expo's push service cannot deliver `liveactivity` pushes, so these go
 * straight to Apple over HTTP/2 with token-based (.p8 / ES256 JWT) auth.
 * Built on Node's http2 + crypto only — no new dependencies.
 *
 * Config (env): APNS_KEY_ID, APNS_TEAM_ID, APNS_PRIVATE_KEY (.p8 contents,
 * literal "\n" sequences are accepted), APNS_BUNDLE_ID, APNS_ENV
 * ("development" → sandbox host, anything else → production).
 * Missing config: logs once and every send is a no-op. Sends never throw.
 */
import http2 from "node:http2";
import crypto from "node:crypto";
import logger from "@/utils/chalkLogger";

export const APNS_HOST_PRODUCTION = "https://api.push.apple.com";
export const APNS_HOST_SANDBOX = "https://api.sandbox.push.apple.com";
/** Apple accepts a provider token for up to 60 minutes; refresh well before. */
const JWT_TTL_MS = 50 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10_000;

export interface ApnsConfig {
  keyId: string;
  teamId: string;
  privateKey: string;
  bundleId: string;
  host: string;
}

export interface LiveActivityPush {
  pushToken: string;
  event: "update" | "end";
  contentState: Record<string, unknown>;
  /** Unix seconds; only meaningful for `end`. */
  dismissalDate?: number;
  alert?: { title: string; body: string };
  /** Unix seconds; defaults to now. */
  timestamp?: number;
  /** 5 (default) or 10. */
  priority?: 5 | 10;
}

export interface ApnsResult {
  ok: boolean;
  skipped?: boolean;
  status?: number;
  reason?: string;
  /** 410 / BadDeviceToken — the caller should forget the token. */
  tokenInvalid?: boolean;
}

export function readApnsConfig(env: NodeJS.ProcessEnv = process.env): ApnsConfig | null {
  const keyId = env.APNS_KEY_ID?.trim();
  const teamId = env.APNS_TEAM_ID?.trim();
  const rawKey = env.APNS_PRIVATE_KEY?.trim();
  const bundleId = env.APNS_BUNDLE_ID?.trim();
  if (!keyId || !teamId || !rawKey || !bundleId) return null;
  return {
    keyId,
    teamId,
    privateKey: rawKey.replace(/\\n/g, "\n"),
    bundleId,
    host: env.APNS_ENV?.trim().toLowerCase() === "development" ? APNS_HOST_SANDBOX : APNS_HOST_PRODUCTION,
  };
}

const b64url = (buf: Buffer | string) => (typeof buf === "string" ? Buffer.from(buf, "utf8") : buf).toString("base64url");

/** ES256 provider token: header {alg, kid}, claims {iss, iat}. */
export function buildProviderToken(cfg: Pick<ApnsConfig, "keyId" | "teamId" | "privateKey">, nowMs = Date.now()): string {
  const header = b64url(JSON.stringify({ alg: "ES256", kid: cfg.keyId }));
  const claims = b64url(JSON.stringify({ iss: cfg.teamId, iat: Math.floor(nowMs / 1000) }));
  const signingInput = `${header}.${claims}`;
  // ieee-p1363 gives the raw r||s signature JWS requires (not DER).
  const sig = crypto.sign("sha256", Buffer.from(signingInput), { key: cfg.privateKey, dsaEncoding: "ieee-p1363" });
  return `${signingInput}.${b64url(sig)}`;
}

export function buildPayload(push: LiveActivityPush, nowMs = Date.now()): Record<string, unknown> {
  const aps: Record<string, unknown> = {
    timestamp: push.timestamp ?? Math.floor(nowMs / 1000),
    event: push.event,
    "content-state": push.contentState,
  };
  if (push.event === "end" && push.dismissalDate !== undefined) aps["dismissal-date"] = push.dismissalDate;
  if (push.alert) aps.alert = push.alert;
  return { aps };
}

export function buildHeaders(cfg: ApnsConfig, push: LiveActivityPush, jwt: string): Record<string, string> {
  return {
    ":method": "POST",
    ":path": `/3/device/${push.pushToken}`,
    authorization: `bearer ${jwt}`,
    "apns-push-type": "liveactivity",
    "apns-topic": `${cfg.bundleId}.push-type.liveactivity`,
    "apns-priority": String(push.priority ?? 5),
    "content-type": "application/json",
  };
}

// ── State (module-level; reset hooks for tests) ──
type Connect = typeof http2.connect;
let connect: Connect = http2.connect;
let session: http2.ClientHttp2Session | null = null;
let cachedJwt: { token: string; atMs: number } | null = null;
let warnedMissing = false;

export function __setHttp2ConnectForTests(fn: Connect | null): void {
  connect = fn ?? http2.connect;
  __resetApnsForTests();
}
export function __resetApnsForTests(): void {
  try { session?.close(); } catch { /* ignore */ }
  session = null;
  cachedJwt = null;
  warnedMissing = false;
}

function getJwt(cfg: ApnsConfig): string {
  const now = Date.now();
  if (!cachedJwt || now - cachedJwt.atMs > JWT_TTL_MS) {
    cachedJwt = { token: buildProviderToken(cfg, now), atMs: now };
  }
  return cachedJwt.token;
}

function getSession(host: string): http2.ClientHttp2Session {
  if (session && !session.closed && !session.destroyed) return session;
  const s = connect(host);
  s.on("error", (err) => {
    logger.warn("APNs", `HTTP/2 session error: ${err instanceof Error ? err.message : String(err)}`);
  });
  s.on("close", () => { if (session === s) session = null; });
  s.unref?.();
  session = s;
  return s;
}

export function isApnsConfigured(): boolean {
  return readApnsConfig() !== null;
}

export async function sendLiveActivityPush(push: LiveActivityPush): Promise<ApnsResult> {
  const cfg = readApnsConfig();
  if (!cfg) {
    if (!warnedMissing) {
      warnedMissing = true;
      logger.warn("APNs", "Live Activity pushes disabled: APNS_KEY_ID/APNS_TEAM_ID/APNS_PRIVATE_KEY/APNS_BUNDLE_ID not all set");
    }
    return { ok: false, skipped: true, reason: "not_configured" };
  }
  if (!/^[0-9a-fA-F]{16,}$/.test(push.pushToken)) {
    return { ok: false, reason: "invalid_token_format", tokenInvalid: true };
  }
  try {
    const jwt = getJwt(cfg);
    const body = JSON.stringify(buildPayload(push));
    const s = getSession(cfg.host);
    return await new Promise<ApnsResult>((resolve) => {
      let settled = false;
      const done = (r: ApnsResult) => { if (!settled) { settled = true; resolve(r); } };
      const req = s.request(buildHeaders(cfg, push, jwt));
      req.setTimeout?.(REQUEST_TIMEOUT_MS, () => {
        req.close?.();
        done({ ok: false, reason: "timeout" });
      });
      let status = 0;
      let data = "";
      req.on("response", (headers) => { status = Number(headers[":status"] ?? 0); });
      req.setEncoding?.("utf8");
      req.on("data", (chunk) => { data += chunk; });
      req.on("end", () => {
        if (status === 200) return done({ ok: true, status });
        let reason = "unknown";
        try { reason = JSON.parse(data)?.reason ?? reason; } catch { /* ignore */ }
        if (reason === "ExpiredProviderToken" || reason === "InvalidProviderToken") cachedJwt = null;
        const tokenInvalid = status === 410 || reason === "BadDeviceToken" || reason === "Unregistered";
        logger.warn("APNs", `Live Activity push rejected: ${status} ${reason}`);
        done({ ok: false, status, reason, tokenInvalid });
      });
      req.on("error", (err) => {
        done({ ok: false, reason: err instanceof Error ? err.message : String(err) });
      });
      req.end(body);
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    logger.warn("APNs", `Live Activity push failed: ${reason}`);
    return { ok: false, reason };
  }
}
