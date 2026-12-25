/** api.learnrithm.com front door: which paths it will and will not forward. */
import { describe, expect, it, vi } from 'vitest';
// @ts-expect-error plain JS Worker module
import gateway, { backendPath } from '../../../gateway/worker.mjs';

describe('gateway paths', () => {
  it('maps the short public paths to the developer API', () => {
    expect(backendPath('/v1/chat')).toBe('/developers/v1/chat');
    expect(backendPath('/v1/users/stu_1@x.com')).toBe('/developers/v1/users/stu_1@x.com');
    expect(backendPath('/dashboard/login')).toBe('/developers/dashboard/login');
    expect(backendPath('/widget.js')).toBe('/developers/widget.js');
    expect(backendPath('/widget/frame')).toBe('/developers/widget/frame');
    expect(backendPath('/llms.txt')).toBe('/developers/llms.txt');
    expect(backendPath('/billing/paystack/callback')).toBe('/developers/billing/paystack/callback');
    // The widget's own pages use the long form.
    expect(backendPath('/developers/v1/chat')).toBe('/developers/v1/chat');
    expect(backendPath('/developers/widget/frame.js')).toBe('/developers/widget/frame.js');
  });

  it('never forwards admin, the learner app, or disguised paths', () => {
    for (const path of [
      '/admin/partners', '/developers/admin/partners', '/api/v2/user/me', '/api/v2/internal/cron/engine-tick', '/mcp', '/oauth/mcp/token',
      '/v2/payment/polar/webhook', '/v1/../admin/partners', '/developers/v1/../../api/v2/health', '/v1//chat', '/v1/%2e%2e/admin', '/widget.json',
      '/v1x', '/developers', '/__monitor/test-worker-exception',
    ]) {
      expect(backendPath(path), path).toBeNull();
    }
  });

  it('forwards method, headers, query and body to the backend binding only', async () => {
    const fetch = vi.fn(async (_req: Request) => new Response('ok'));
    const req = new Request('https://api.learnrithm.com/v1/logs?limit=5', { method: 'POST', headers: { Authorization: 'Bearer lrn_live_x', 'x-learnrithm-monitor-probe': '1' }, body: '{"a":1}' });
    const res = await gateway.fetch(req, { BACKEND: { fetch } });
    expect(await res.text()).toBe('ok');
    const sent = fetch.mock.calls[0][0];
    expect(sent.url).toBe('https://backend.learnrithm.com/developers/v1/logs?limit=5');
    expect(sent.method).toBe('POST');
    expect(sent.headers.get('authorization')).toBe('Bearer lrn_live_x');
    expect(sent.headers.get('x-learnrithm-monitor-probe')).toBeNull();
    expect(await sent.text()).toBe('{"a":1}');

    const blocked = await gateway.fetch(new Request('https://api.learnrithm.com/developers/admin/partners'), { BACKEND: { fetch } });
    expect(blocked.status).toBe(404);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
