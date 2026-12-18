import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import jwt from 'jsonwebtoken';

vi.mock('@/config/db/prisma', () => ({
  default: { user: { findUnique: vi.fn() } },
}));

import prisma from '@/config/db/prisma';
import userRouter from '@/routes/api/v2/user';
import { ENV } from '@/validations/envSchema';

const app = express();
app.use('/user', userRouter);
const pm = prisma.user as any;

const sign = (id: string) =>
  jwt.sign({ user: { id } }, ENV.FRONTEND_HMAC_KEY || ENV.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' });

describe('GET /user/account-status', () => {
  beforeEach(() => vi.clearAllMocks());

  it('requires a session', async () => {
    const res = await request(app).get('/user/account-status');
    expect(res.status).toBe(401);
  });

  it('rejects a forged token', async () => {
    const res = await request(app).get('/user/account-status').set('Authorization', 'Bearer nope');
    expect(res.status).toBe(401);
  });

  it('returns archived:false for an active user', async () => {
    const id = '507f1f77bcf86cd799439a01';
    pm.findUnique.mockResolvedValue({ id, archived: false });
    const res = await request(app).get('/user/account-status').set('Authorization', `Bearer ${sign(id)}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ archived: false, userId: id });
  });

  it('answers 401 Account is disabled for an archived user', async () => {
    const id = '507f1f77bcf86cd799439a02';
    pm.findUnique.mockResolvedValue({ id, archived: true });
    const res = await request(app).get('/user/account-status').set('Authorization', `Bearer ${sign(id)}`);
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('Account is disabled');
  });
});
