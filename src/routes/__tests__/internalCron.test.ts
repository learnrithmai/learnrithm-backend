import { describe, it, expect, vi, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';

vi.mock('@/services/scheduler/streakReminderService', () => ({
  runStreakAtRiskSweep: vi.fn().mockResolvedValue({ processed: 3, notified: 1 }),
}));
vi.mock('@/services/notifications/scheduler', () => ({ runEngineTick: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/services/notifications/sender', () => ({ processReceipts: vi.fn().mockResolvedValue(2) }));

vi.mock('../../../cloudflare/container', () => ({ BackendContainer: class {} }));
vi.mock('../../../cloudflare/monitor', () => ({ MonitorState: class {}, PROBE_HEADER: 'x-learnrithm-monitor-probe' }));

import internalCron from '@/routes/api/v2/internalCron';
// Loaded via a non-literal path so tsc (rootDir: src) doesn't pull the
// Worker into the app typecheck; vitest resolves it normally.
const WORKER_PATH = '../../../cloudflare/worker';
type WorkerMod = {
  cronJobsFor: (t: number) => string[];
  internalCronHeaders: (env: Record<string, unknown>) => Record<string, string>;
};
const loadWorker = () => import(/* @vite-ignore */ WORKER_PATH) as Promise<WorkerMod>;

const app = express().use('/internal', internalCron);

afterEach(() => {
  delete process.env.BACKEND_INTERNAL_SECRET;
});

describe('internal cron routes', () => {
  it('404 without the cron header', async () => {
    const res = await request(app).post('/internal/cron/streak-sweep');
    expect(res.status).toBe(404);
  });
  it('runs the sweep with the worker header (no secret configured)', async () => {
    const res = await request(app).post('/internal/cron/streak-sweep').set('x-internal-cron', '1');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, processed: 3, notified: 1 });
  });
  it('requires the secret when BACKEND_INTERNAL_SECRET is set', async () => {
    process.env.BACKEND_INTERNAL_SECRET = 's3cret';
    expect((await request(app).post('/internal/cron/engine-tick').set('x-internal-cron', '1')).status).toBe(404);
    const ok = await request(app).post('/internal/cron/engine-tick').set('x-internal-secret', 's3cret');
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ success: true, receipts: 2 });
  });
});

describe('worker cron schedule', () => {
  it('runs sweep + engine on quarter hours only', async () => {
    const { cronJobsFor } = await loadWorker();
    expect(cronJobsFor(Date.parse('2026-08-12T20:15:00Z'))).toEqual(['cron/streak-sweep', 'cron/engine-tick']);
    expect(cronJobsFor(Date.parse('2026-08-12T20:20:00Z'))).toEqual([]);
  });
  it('adds the secret header only when configured', async () => {
    const { internalCronHeaders } = await loadWorker();
    expect(internalCronHeaders({ BACKEND: {} })).toEqual({ 'x-internal-cron': '1' });
    expect(internalCronHeaders({ BACKEND: {}, BACKEND_INTERNAL_SECRET: 'k' })).toMatchObject({ 'x-internal-secret': 'k' });
  });
});

describe('worker monitor key gate', () => {
  const KEY = 'k'.repeat(32);
  const fetchMock = vi.fn(async () => new Response('proxied', { status: 200 }));
  const env = () => ({ BACKEND: { getByName: () => ({ fetch: fetchMock }) }, MONITOR_API_KEY: KEY });
  const call = async (path: string, init: RequestInit = {}, e: Record<string, unknown> = env()) => {
    const mod = (await loadWorker()) as any;
    return mod.default.fetch(new Request(`https://backend.learnrithm.com${path}`, init), e);
  };
  it('internal routes stay 404 without the key, pass with it', async () => {
    expect((await call('/api/v2/internal/monitor/incidents')).status).toBe(404);
    expect((await call('/api/v2/internal/cron/streak-sweep', { method: 'POST', headers: { 'x-monitor-key': KEY } })).status).toBe(404);
    expect((await call('/api/v2/internal/monitor/incidents', { headers: { 'x-monitor-key': KEY } })).status).toBe(200);
  });
  it('forwards the keyed config check (which secrets are set), hides it without the key', async () => {
    expect((await call('/api/v2/internal/monitor/config')).status).toBe(404);
    expect((await call('/api/v2/internal/monitor/config', { headers: { 'x-monitor-key': 'nope' } })).status).toBe(404);
    expect((await call('/api/v2/internal/monitor/config', { headers: { 'x-monitor-key': KEY } })).status).toBe(200);
  });
  it('forwards the keyed AI usage test report, hides it without the key', async () => {
    const path = '/api/v2/internal/monitor/ai-usage/report?period=daily';
    expect((await call(path, { method: 'POST' })).status).toBe(404);
    expect((await call(path, { method: 'POST', headers: { 'x-monitor-key': 'nope' } })).status).toBe(404);
    expect((await call(path, { method: 'POST', headers: { 'x-monitor-key': KEY } })).status).toBe(200);
    expect((await call('/api/v2/internal/monitor/ai-usage/other', { method: 'POST', headers: { 'x-monitor-key': KEY } })).status).toBe(404);
  });
  it('worker exception hook: 404 unless keyed POST, throws when authorized', async () => {
    expect((await call('/__monitor/test-worker-exception', { method: 'POST' })).status).toBe(404);
    expect((await call('/__monitor/test-worker-exception', { method: 'POST', headers: { 'x-monitor-key': 'nope' } })).status).toBe(404);
    expect((await call('/__monitor/test-worker-exception', { method: 'POST', headers: { 'x-monitor-key': KEY } }, { ...env(), MONITOR_API_KEY: undefined })).status).toBe(404);
    await expect(call('/__monitor/test-worker-exception', { method: 'POST', headers: { 'x-monitor-key': KEY } })).rejects.toThrow(/deliberate/);
  });
});
