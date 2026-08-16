import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import express from 'express';

vi.mock('@/config/db/prisma', () => {
  const mock = { conceptMastery: { findMany: vi.fn() }, learningEvidence: { findMany: vi.fn() } };
  return { default: mock };
});
vi.mock('@/middleware/auth/frontendSessionAuth', () => ({
  default: (req: any, _res: any, next: any) => { req.user = { id: 'u1' }; next(); },
  frontendSessionAuth: (req: any, _res: any, next: any) => { req.user = { id: 'u1' }; next(); },
}));
vi.mock('@/services/mastery/conceptMasteryService', () => ({
  getWeakConcepts: vi.fn().mockResolvedValue([{ conceptId: 'c1', mastery: 0.2, subject: 'Math', topic: 'Algebra' }]),
  getMastery: vi.fn().mockResolvedValue({ mastery: 0.5, attempts: 3 }),
  recomputeMastery: vi.fn().mockResolvedValue({ mastery: 0.5 }),
}));

import prisma from '@/config/db/prisma';
import masteryDebugRouter from '@/routes/api/v2/masteryDebug';

const app = express();
app.use(express.json());
app.use('/mastery-debug', masteryDebugRouter);
const mp = prisma as unknown as { conceptMastery: { findMany: ReturnType<typeof vi.fn> } };

beforeEach(() => vi.clearAllMocks());

describe('GET /mastery-debug/profile', () => {
  it("returns the requesting user's mastery + weak concepts (self-scoped)", async () => {
    mp.conceptMastery.findMany.mockResolvedValue([{ conceptId: 'c1', mastery: 0.5, subject: 'Math', topic: 'Algebra', attempts: 3 }]);
    const res = await request(app).get('/mastery-debug/profile');
    expect(res.status).toBe(200);
    expect(res.body.mastery[0].conceptId).toBe('c1');
    expect(res.body.weakConcepts[0].conceptId).toBe('c1');
  });
});

describe('POST /mastery-debug/recompute', () => {
  it('triggers a recompute for the given concept', async () => {
    const res = await request(app).post('/mastery-debug/recompute').send({ conceptId: 'c1' });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });
  it('400s when conceptId is missing', async () => {
    const res = await request(app).post('/mastery-debug/recompute').send({});
    expect(res.status).toBe(400);
  });
});
