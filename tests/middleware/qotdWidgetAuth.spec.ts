import { describe, it, expect, vi, beforeEach } from 'vitest';
import jwt from 'jsonwebtoken';

vi.mock('@/config/db/prisma', () => ({ default: { user: { findUnique: vi.fn() } } }));

import prisma from '@/config/db/prisma';
import frontendSessionAuth from '@/middleware/auth/frontendSessionAuth';
import { issueQotdWidgetToken, verifyQotdWidgetToken, qotdAuth } from '@/middleware/auth/qotdWidgetAuth';
import { ENV } from '@/validations/envSchema';

const mp = prisma as any;
function res() {
  const r: any = { statusCode: 200 };
  r.status = (c: number) => ((r.statusCode = c), r);
  r.json = (b: unknown) => ((r.body = b), r);
  return r;
}
const req = (token?: string) => ({ headers: token ? { authorization: `Bearer ${token}` } : {}, method: 'GET', path: '/x' }) as any;

beforeEach(() => {
  vi.resetAllMocks();
  mp.user.findUnique.mockResolvedValue({ id: 'u1', email: 'a@b.c', archived: false });
});

describe('question-of-the-day widget token', () => {
  it('round-trips and lasts 30 days', () => {
    const now = new Date('2026-12-18T10:00:00Z');
    const { token, expiresAt } = issueQotdWidgetToken('u1', now);
    expect(expiresAt).toBe('2027-01-17T10:00:00.000Z');
    expect(jwt.decode(token)).toMatchObject({ wid: 'u1', scope: 'qotd', aud: 'qotd-widget' });
    expect(jwt.decode(token)).not.toHaveProperty('sub');
    expect(verifyQotdWidgetToken(issueQotdWidgetToken('u1').token)).toBe('u1');
  });

  it('is rejected by the normal session auth (cannot be used on any other route)', async () => {
    const r = res();
    const next = vi.fn();
    await frontendSessionAuth(req(issueQotdWidgetToken('u1').token), r, next);
    expect(next).not.toHaveBeenCalled();
    expect(r.statusCode).toBe(401);
  });

  it('a session token, a forged scope or an expired token is not a widget token', () => {
    expect(verifyQotdWidgetToken(jwt.sign({ sub: 'u1' }, ENV.JWT_SECRET))).toBeNull();
    expect(verifyQotdWidgetToken(jwt.sign({ wid: 'u1', scope: 'qotd' }, ENV.JWT_SECRET, { audience: 'qotd-widget' }))).toBeNull();
    expect(verifyQotdWidgetToken(issueQotdWidgetToken('u1', new Date('2020-01-01T00:00:00Z')).token)).toBeNull();
    expect(verifyQotdWidgetToken('garbage')).toBeNull();
  });

  it('qotdAuth accepts a widget token, and a normal session, and rejects archived users / no token', async () => {
    const next = vi.fn();
    const q = req(issueQotdWidgetToken('u1').token);
    await qotdAuth(q, res(), next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(q.user.id).toBe('u1');

    const s = req(jwt.sign({ sub: 'u1' }, ENV.JWT_SECRET));
    await qotdAuth(s, res(), next);
    expect(next).toHaveBeenCalledTimes(2);

    mp.user.findUnique.mockResolvedValue({ id: 'u2', archived: true });
    const r = res();
    await qotdAuth(req(issueQotdWidgetToken('u2').token), r, next);
    expect(r.statusCode).toBe(401);

    const none = res();
    await qotdAuth(req(), none, next);
    expect(none.statusCode).toBe(401);
    expect(next).toHaveBeenCalledTimes(2);
  });
});
