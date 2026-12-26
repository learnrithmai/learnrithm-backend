/**
 * Cartesia access tokens for the browser. The API key (CARTESIA_API_KEY, a
 * Cloudflare secret forwarded to the container) never leaves the server; the
 * browser gets a short-lived token that can only do TTS and STT.
 */
export const CARTESIA_API_BASE = process.env.CARTESIA_API_BASE ?? "https://api.cartesia.ai";
export const CARTESIA_VERSION = "2026-08-14";
/** Speech model the browser asks for (word timestamps supported). */
export const CARTESIA_TTS_MODEL = process.env.CARTESIA_TTS_MODEL ?? "sonic-3.6";
/** Listening model with built-in turn detection. */
export const CARTESIA_STT_MODEL = process.env.CARTESIA_STT_MODEL ?? "ink-2";

export class CartesiaError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
  }
}

export async function mintCartesiaToken(expiresInSeconds: number): Promise<{ token: string; expiresAtMs: number }> {
  const key = process.env.CARTESIA_API_KEY;
  if (!key) throw new CartesiaError("CARTESIA_API_KEY is not configured", 503);
  const expiresIn = Math.max(60, Math.min(3600, Math.round(expiresInSeconds)));
  const started = Date.now();
  const res = await fetch(`${CARTESIA_API_BASE}/access-token`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Cartesia-Version": CARTESIA_VERSION,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ grants: { tts: true, stt: true }, expires_in: expiresIn }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    throw new CartesiaError(`Cartesia token mint failed (${res.status})`, res.status >= 500 ? 502 : 503);
  }
  const body = (await res.json()) as { token?: string };
  if (!body.token) throw new CartesiaError("Cartesia returned no token", 502);
  return { token: body.token, expiresAtMs: started + expiresIn * 1000 };
}
