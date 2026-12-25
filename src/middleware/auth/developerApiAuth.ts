/**
 * Authentication for /developers/v1.
 *
 * `Authorization: Bearer lrn_live_…`  secret key, server to server only: a
 *   request that carries an Origin header is refused, because a secret key in
 *   a browser is a leaked key.
 * `Authorization: Bearer lrn_sess_…`  one-hour end-user session, used by our
 *   own widget iframe; accepted only for routes that opt in, and only from
 *   this server's own origin.
 *
 * Failed attempts are counted per IP and lock the IP out for a while.
 */
import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { ENV } from '@/validations/envSchema';
import { getClientIp } from '@/utils/clientIp';
import { developerApiEnabled, publicApiUrl } from '@/services/developerApi/config';
import { DevApiError, checkRate, isIpLockedOut, recordAuthFailure } from '@/services/developerApi/guard';
import { KEY_PREFIX, SESSION_PREFIX, hashKey, looksLikeKey, verifySession, type SessionClaims } from '@/services/developerApi/keys';
import { devStore, type Partner } from '@/services/developerApi/store';

export interface DevAuth {
  partner: Partner;
  keyId: string;
  via: 'key' | 'session';
  session: SessionClaims | null;
}

declare module 'express-serve-static-core' {
  interface Request {
    devAuth?: DevAuth;
  }
}

function ownOrigins(): string[] {
  const out: string[] = [];
  // The widget frame is served from the public API address or from this server.
  for (const url of [publicApiUrl(), process.env.SERVER_URL, ENV.SERVER_URL]) {
    try {
      if (url) out.push(new URL(url).origin);
    } catch {
      /* ignore a malformed SERVER_URL */
    }
  }
  return out;
}

function sameHost(origin: string, req: Request): boolean {
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function bearer(req: Request): string {
  const header = req.headers.authorization ?? '';
  return header.startsWith('Bearer ') ? header.slice(7).trim() : '';
}

const lastTouched = new Map<string, number>();

export function developerApiAuth(options: { allowSession?: boolean } = {}) {
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      if (!developerApiEnabled()) throw new DevApiError(503, 'service_unavailable', 'The developer API is temporarily unavailable.');
      const ip = getClientIp(req);
      if (await isIpLockedOut(ip)) throw new DevApiError(429, 'too_many_failed_attempts', 'Too many failed attempts. Try again later.');
      const token = bearer(req);
      const origin = req.headers.origin;
      const unauthorized = async (): Promise<never> => {
        await recordAuthFailure(ip);
        throw new DevApiError(401, 'invalid_api_key', 'Missing or invalid API key.');
      };

      if (token.startsWith(SESSION_PREFIX)) {
        if (!options.allowSession) throw new DevApiError(403, 'secret_key_required', 'This endpoint needs your secret API key.');
        if (origin && !ownOrigins().includes(origin) && !sameHost(origin, req)) {
          throw new DevApiError(403, 'origin_not_allowed', 'Session tokens only work inside the Learnrithm widget.');
        }
        const claims = verifySession(token);
        if (!claims) return void (await unauthorized());
        const store = devStore();
        const [partner, key] = await Promise.all([store.getPartner(claims.partnerId), store.getKey(claims.keyId)]);
        // Revoking the key that minted a session ends the session too.
        if (!partner || !key || key.revokedAt || (key.expiresAt && key.expiresAt <= Date.now())) return void (await unauthorized());
        if (!partner.enabled) throw new DevApiError(403, 'account_disabled', 'This account is disabled.');
        await checkRate('session', `${partner._id}:${claims.endUserId}`);
        req.devAuth = { partner, keyId: key._id, via: 'session', session: claims };
        next();
        return;
      }

      if (!token.startsWith(KEY_PREFIX) || !looksLikeKey(token)) return void (await unauthorized());
      if (origin) {
        throw new DevApiError(403, 'secret_key_in_browser', 'Secret API keys must only be used from your server. If this key was shipped to a browser, revoke it.');
      }
      const store = devStore();
      const hash = hashKey(token);
      const key = await store.findKeyByHash(hash);
      // Lookup is by SHA-256 of a 256-bit random key; the constant-time compare is belt and braces.
      if (!key || !crypto.timingSafeEqual(Buffer.from(key.hash), Buffer.from(hash))) return void (await unauthorized());
      if (key.revokedAt) throw new DevApiError(401, 'api_key_revoked', 'This API key was revoked.');
      if (key.expiresAt && key.expiresAt <= Date.now()) throw new DevApiError(401, 'api_key_expired', 'This API key has expired.');
      const partner = await store.getPartner(key.partnerId);
      if (!partner) return void (await unauthorized());
      if (!partner.enabled) throw new DevApiError(403, 'account_disabled', 'This account is disabled.');
      if (partner.ipAllowlist.length > 0 && !partner.ipAllowlist.includes(ip)) {
        throw new DevApiError(403, 'ip_not_allowed', 'This IP address is not on the account allowlist.');
      }
      await checkRate('key', key._id);
      const now = Date.now();
      if (now - (lastTouched.get(key._id) ?? 0) > 60_000) {
        lastTouched.set(key._id, now);
        void store.touchKey(key._id, now).catch(() => undefined);
      }
      req.devAuth = { partner, keyId: key._id, via: 'key', session: null };
      next();
    } catch (error) {
      next(error);
    }
  };
}
