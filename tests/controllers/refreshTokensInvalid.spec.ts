import { describe, it, expect, vi, beforeEach } from 'vitest';
import jwt from 'jsonwebtoken';

// Real verifyToken (and its JWT error mapping) runs; only the DB is mocked.
const prismaMock = vi.hoisted(() => ({
  token: { findFirst: vi.fn(), delete: vi.fn() },
  user: { findFirst: vi.fn() },
}));
vi.mock('../../src/config/db/prisma', () => ({ prisma: prismaMock, default: prismaMock }));

import { refreshTokens } from '../../src/controllers/auth-controller';
import { ENV } from '../../src/validations/envSchema';

function run(token: string) {
  const res: any = { statusCode: 200, body: undefined, cleared: [] as string[] };
  res.status = vi.fn((c: number) => { res.statusCode = c; return res; });
  res.json = vi.fn((b: unknown) => { res.body = b; return res; });
  res.clearCookie = vi.fn((n: string) => { res.cleared.push(n); return res; });
  res.cookie = vi.fn(() => res);
  const req: any = { cookies: {}, body: { refreshToken: token }, headers: {}, get: () => undefined };
  return new Promise<any>((resolve) => {
    const out = refreshTokens(req, res, (e: unknown) => { res.nextErr = e; resolve(res); });
    Promise.resolve(out).then(() => setTimeout(() => resolve(res), 0));
  });
}

const secret = (ENV as any).JWT_SECRET || process.env.JWT_SECRET || 'test-secret';

describe('POST /auth/refresh-tokens with a bad refresh token', () => {
  beforeEach(() => vi.clearAllMocks());

  it('expired token → 401 (not 500) and clears the cookie', async () => {
    const expired = jwt.sign({ sub: 'u1', type: 'refresh' }, secret, { expiresIn: -10 });
    const res = await run(expired);
    expect(res.statusCode).toBe(401);
    expect(res.cleared).toContain('jwt');
  });

  it('malformed token → 401 (not 500)', async () => {
    const res = await run('not-a-jwt');
    expect(res.statusCode).toBe(401);
  });

  it('token signed with the wrong secret → 401 (not 500)', async () => {
    const forged = jwt.sign({ sub: 'u1', type: 'refresh' }, 'wrong-secret-xyz', { expiresIn: 3600 });
    const res = await run(forged);
    expect(res.statusCode).toBe(401);
  });
});
