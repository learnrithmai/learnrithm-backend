/**
 * Developer API credentials.
 *
 *  - Secret key  `lrn_live_<43 random chars><6 char checksum>`: lives on the
 *    partner's server only. We store its SHA-256, never the key.
 *  - Session token `lrn_sess_<jwt>`: minted by the partner's server for ONE
 *    end user, valid for an hour, safe to hand to a browser (the widget).
 *
 * The fixed prefix and checksum let leak scanners recognise a key without
 * asking us; the checksum is not a security property.
 */
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { ENV } from '@/validations/envSchema';
import { DEV_LIMITS } from './config';

export const KEY_PREFIX = 'lrn_live_';
export const SESSION_PREFIX = 'lrn_sess_';
const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

function crc32(text: string): number {
  let crc = ~0;
  for (let i = 0; i < text.length; i++) {
    crc ^= text.charCodeAt(i);
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}
function checksum(body: string): string {
  let n = crc32(body);
  let out = '';
  for (let i = 0; i < 6; i++) {
    out = BASE62[n % 62] + out;
    n = Math.floor(n / 62);
  }
  return out;
}
function randomBase62(length: number): string {
  let out = '';
  while (out.length < length) {
    for (const byte of crypto.randomBytes(length)) {
      // Reject bytes that would bias the distribution.
      if (byte < 248 && out.length < length) out += BASE62[byte % 62];
    }
  }
  return out;
}

export function hashKey(key: string): string {
  return crypto.createHash('sha256').update(key).digest('hex');
}

export function generateKey(): { key: string; hash: string; display: string } {
  const body = randomBase62(43);
  const key = `${KEY_PREFIX}${body}${checksum(body)}`;
  return { key, hash: hashKey(key), display: `${KEY_PREFIX}${body.slice(0, 4)}…${key.slice(-4)}` };
}

/** Shape + checksum check, so junk never reaches the database. */
export function looksLikeKey(key: string): boolean {
  if (!key.startsWith(KEY_PREFIX)) return false;
  const rest = key.slice(KEY_PREFIX.length);
  if (!/^[0-9A-Za-z]{49}$/.test(rest)) return false;
  return checksum(rest.slice(0, 43)) === rest.slice(43);
}

// Derived from JWT_SECRET so a session token can never pass as an app JWT
// (or the reverse), even though both are HS256.
function sessionSecret(): string {
  return crypto.createHmac('sha256', ENV.JWT_SECRET).update('developer-api-session-v1').digest('hex');
}
const AUDIENCE = 'learnrithm-developer-session';

export interface SessionClaims {
  partnerId: string;
  keyId: string;
  endUserId: string;
  email: string | null;
  name: string | null;
}

export function mintSession(claims: SessionClaims, ttlSec: number = DEV_LIMITS.sessionTtlSec): { token: string; expiresAt: number } {
  const token = jwt.sign(
    { pid: claims.partnerId, kid: claims.keyId, eu: claims.endUserId, em: claims.email ?? undefined, nm: claims.name ?? undefined },
    sessionSecret(),
    { algorithm: 'HS256', audience: AUDIENCE, expiresIn: ttlSec },
  );
  return { token: `${SESSION_PREFIX}${token}`, expiresAt: Date.now() + ttlSec * 1000 };
}

export function verifySession(token: string): SessionClaims | null {
  if (!token.startsWith(SESSION_PREFIX)) return null;
  try {
    const p = jwt.verify(token.slice(SESSION_PREFIX.length), sessionSecret(), { algorithms: ['HS256'], audience: AUDIENCE }) as Record<string, unknown>;
    if (typeof p.pid !== 'string' || typeof p.kid !== 'string' || typeof p.eu !== 'string') return null;
    return {
      partnerId: p.pid,
      keyId: p.kid,
      endUserId: p.eu,
      email: typeof p.em === 'string' ? p.em : null,
      name: typeof p.nm === 'string' ? p.nm : null,
    };
  } catch {
    return null;
  }
}
