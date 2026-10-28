/**
 * Regression tests: admin-shaped routes require the server x-admin-key.
 *
 * The inactive-user email triggers and analytics/report routes shipped with
 * no guard at all — any unauthenticated caller could trigger tenant-wide
 * reengagement email campaigns from the company's sending domains or fire
 * report generation (rsift appraisal finding "Tenant-wide triggers exposed
 * without authentication"). Both routers now apply requireAdminKey, the same
 * gate as /admin/backfill-kit.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import express from 'express';

vi.mock('@/services/scheduler/inactiveUserEmailService', () => ({
  getInactiveUsers: vi.fn().mockResolvedValue([]),
  processInactiveUserBatch: vi.fn().mockResolvedValue(3),
  processAllInactiveUsers: vi.fn().mockResolvedValue(7),
}));
vi.mock('@/controllers/analytics-controller', () => ({
  generateReport: vi.fn((_req: any, res: any) => { res.status(200).json({ started: true }); }),
  getAnalyticsStatus: vi.fn((_req: any, res: any) => { res.status(200).json({ ok: true }); }),
}));

import notificationAdminRouter from '@/routes/api/v2/notification';
import analyticsRouter from '@/routes/api/v2/analytics';
import { ENV } from '@/validations/envSchema';
import {
  getInactiveUsers,
  processInactiveUserBatch,
  processAllInactiveUsers,
} from '@/services/scheduler/inactiveUserEmailService';
import { generateReport } from '@/controllers/analytics-controller';

const notifApp = express();
notifApp.use(express.json());
notifApp.use('/admin/notifications', notificationAdminRouter);

const analyticsApp = express();
analyticsApp.use(express.json());
analyticsApp.use('/analytics', analyticsRouter);

const adminKey = () => ({ 'x-admin-key': ENV.JWT_SECRET });

beforeEach(() => {
  vi.clearAllMocks();
});

describe('inactive-user email triggers (admin-shaped)', () => {
  it('returns 403 without the admin key (regression: route was unauthenticated)', async () => {
    const res = await request(notifApp).post('/admin/notifications/inactive-users/process-batch');
    expect(res.status).toBe(403);
    expect(processInactiveUserBatch).not.toHaveBeenCalled();
  });

  it('returns 403 with a WRONG admin key', async () => {
    const res = await request(notifApp)
      .post('/admin/notifications/inactive-users/process-all')
      .set({ 'x-admin-key': 'not-the-secret' });
    expect(res.status).toBe(403);
    expect(processAllInactiveUsers).not.toHaveBeenCalled();
  });

  it('allows the batch trigger with the correct admin key', async () => {
    const res = await request(notifApp)
      .post('/admin/notifications/inactive-users/process-batch')
      .set(adminKey());
    expect(res.status).toBe(200);
    expect(res.body.emailsSent).toBe(3);
  });

  it('guards the tenant-wide inactive-users count too', async () => {
    const denied = await request(notifApp).get('/admin/notifications/inactive-users/count');
    expect(denied.status).toBe(403);
    expect(getInactiveUsers).not.toHaveBeenCalled();

    const allowed = await request(notifApp)
      .get('/admin/notifications/inactive-users/count')
      .set(adminKey());
    expect(allowed.status).toBe(200);
  });
});

describe('analytics report/status (admin-shaped)', () => {
  it('returns 403 for report generation without the admin key', async () => {
    const res = await request(analyticsApp).post('/analytics/report');
    expect(res.status).toBe(403);
    expect(generateReport).not.toHaveBeenCalled();
  });

  it('allows report generation with the correct admin key', async () => {
    const res = await request(analyticsApp).post('/analytics/report').set(adminKey());
    expect(res.status).toBe(200);
  });

  it('guards the status endpoint', async () => {
    const denied = await request(analyticsApp).get('/analytics/status');
    expect(denied.status).toBe(403);

    const allowed = await request(analyticsApp).get('/analytics/status').set(adminKey());
    expect(allowed.status).toBe(200);
  });
});
