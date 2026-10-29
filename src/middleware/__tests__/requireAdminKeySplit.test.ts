/**
 * Regression tests: the admin key is no longer JWT_SECRET in production.
 *
 * requireAdminKey used to compare x-admin-key against JWT_SECRET, so the
 * session-signing secret doubled as the admin key. It now prefers a
 * dedicated ADMIN_API_KEY; JWT_SECRET remains a fallback ONLY outside
 * production (dev/test keep working before the var is provisioned; a
 * production deployment that only sets JWT_SECRET fails closed).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ENV } from '@/validations/envSchema';
import requireAdminKey, { resolveAdminSecret } from '@/middleware/requireAdminKey';

const ORIGINAL_NODE_ENV = process.env.NODE_ENV;
const ORIGINAL_ADMIN_KEY = process.env.ADMIN_API_KEY;

const makeReq = (headers: Record<string, string> = {}) =>
  ({ headers } as any);

const makeRes = () => {
  const res: any = {
    statusCode: 0,
    body: null as any,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
  return res;
};

beforeEach(() => {
  delete process.env.ADMIN_API_KEY;
});

afterEach(() => {
  if (ORIGINAL_NODE_ENV === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = ORIGINAL_NODE_ENV;
  if (ORIGINAL_ADMIN_KEY === undefined) delete process.env.ADMIN_API_KEY;
  else process.env.ADMIN_API_KEY = ORIGINAL_ADMIN_KEY;
  vi.restoreAllMocks();
});

describe('requireAdminKey — production has no JWT_SECRET fallback', () => {
  it('rejects x-admin-key=JWT_SECRET in production when only JWT_SECRET is set (regression)', () => {
    process.env.NODE_ENV = 'production';
    expect(resolveAdminSecret()).toBeUndefined();

    const res = makeRes();
    const next = vi.fn();
    requireAdminKey(makeReq({ 'x-admin-key': ENV.JWT_SECRET }), res, next);

    expect(res.statusCode).toBe(403);
    expect(next).not.toHaveBeenCalled();
  });

  it('rejects in production even with NO x-admin-key header at all', () => {
    process.env.NODE_ENV = 'production';
    const res = makeRes();
    const next = vi.fn();
    requireAdminKey(makeReq(), res, next);

    expect(res.statusCode).toBe(403);
    expect(next).not.toHaveBeenCalled();
  });

  it('accepts the dedicated ADMIN_API_KEY in production', () => {
    process.env.NODE_ENV = 'production';
    process.env.ADMIN_API_KEY = 'dedicated-admin-key-123';
    expect(resolveAdminSecret()).toBe('dedicated-admin-key-123');

    const res = makeRes();
    const next = vi.fn();
    requireAdminKey(makeReq({ 'x-admin-key': 'dedicated-admin-key-123' }), res, next);

    expect(next).toHaveBeenCalledTimes(1);
  });

  it('no longer accepts JWT_SECRET once ADMIN_API_KEY is provisioned (stale key dies)', () => {
    process.env.NODE_ENV = 'production';
    process.env.ADMIN_API_KEY = 'dedicated-admin-key-123';

    const res = makeRes();
    const next = vi.fn();
    requireAdminKey(makeReq({ 'x-admin-key': ENV.JWT_SECRET }), res, next);

    expect(res.statusCode).toBe(403);
    expect(next).not.toHaveBeenCalled();
  });
});

describe('requireAdminKey — non-production keeps the JWT_SECRET fallback', () => {
  it('accepts x-admin-key=JWT_SECRET outside production (dev/test back-compat)', () => {
    process.env.NODE_ENV = 'development';
    expect(resolveAdminSecret()).toBe(ENV.JWT_SECRET);

    const res = makeRes();
    const next = vi.fn();
    requireAdminKey(makeReq({ 'x-admin-key': ENV.JWT_SECRET }), res, next);

    expect(next).toHaveBeenCalledTimes(1);
  });

  it('rejects a wrong key outside production', () => {
    process.env.NODE_ENV = 'development';
    const res = makeRes();
    const next = vi.fn();
    requireAdminKey(makeReq({ 'x-admin-key': 'not-the-secret' }), res, next);

    expect(res.statusCode).toBe(403);
    expect(next).not.toHaveBeenCalled();
  });

  it('prefers ADMIN_API_KEY over JWT_SECRET outside production too', () => {
    process.env.NODE_ENV = 'development';
    process.env.ADMIN_API_KEY = 'dev-dedicated-key';

    expect(resolveAdminSecret()).toBe('dev-dedicated-key');

    const jwtRes = makeRes();
    const jwtNext = vi.fn();
    requireAdminKey(makeReq({ 'x-admin-key': ENV.JWT_SECRET }), jwtRes, jwtNext);
    expect(jwtRes.statusCode).toBe(403);

    const okRes = makeRes();
    const okNext = vi.fn();
    requireAdminKey(makeReq({ 'x-admin-key': 'dev-dedicated-key' }), okRes, okNext);
    expect(okNext).toHaveBeenCalledTimes(1);
  });
});
