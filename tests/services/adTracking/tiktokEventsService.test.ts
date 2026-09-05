// tests/services/adTracking/tiktokEventsService.test.ts
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock fetch before importing the service
const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

const { sendTikTokEvent, TIKTOK_EVENTS } = await import('@/services/adTracking/tiktokEventsService');

describe('sendTikTokEvent (Events API 2.0 shape)', () => {
  const ORIGINAL_ENV = { ...process.env };
  beforeEach(() => {
    process.env.TIKTOK_PIXEL_ID = 'TEST_PIXEL';
    process.env.TIKTOK_ACCESS_TOKEN = 'TEST_TOKEN';
    fetchMock.mockReset();
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ code: 0, message: 'OK', request_id: 'r1' }),
    });
  });
  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it('sends the 2.0 envelope: event_source/event_source_id/data[]', async () => {
    await sendTikTokEvent({
      eventName: 'CompletePayment',
      value: 9.99,
      currency: 'USD',
      orderId: 'order_1',
      userEmail: 'Peter@Example.com',
      userId: 'user_1',
      userIp: '1.2.3.4',
      userAgent: 'jest-agent',
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://business-api.tiktok.com/open_api/v1.3/event/track/');
    expect(init.headers['Access-Token']).toBe('TEST_TOKEN');
    const body = JSON.parse(init.body);
    expect(body.event_source).toBe('web');
    expect(body.event_source_id).toBe('TEST_PIXEL');
    expect(Array.isArray(body.data)).toBe(true);
    expect(body.data).toHaveLength(1);
    // NO legacy fields anywhere
    expect(body.pixel_code).toBeUndefined();
    expect(body.data[0].timestamp).toBeUndefined();
    expect(body.data[0].context).toBeUndefined();
  });

  it('event_time is unix SECONDS (integer), not ISO string', async () => {
    const before = Math.floor(Date.now() / 1000);
    await sendTikTokEvent({ eventName: 'ViewContent', userId: 'u1', eventId: 'e1' });
    const after = Math.floor(Date.now() / 1000);
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.data[0].event_time).toBeGreaterThanOrEqual(before);
    expect(body.data[0].event_time).toBeLessThanOrEqual(after);
    expect(Number.isInteger(body.data[0].event_time)).toBe(true);
  });

  it('user block: phone field name, hashed email/external_id, raw ip/ua inside user', async () => {
    await sendTikTokEvent({
      eventName: 'CompletePayment',
      value: 1,
      currency: 'USD',
      orderId: 'o1',
      userEmail: 'peter@example.com',
      userPhone: '(+1) 213-373-4253',
      userId: 'user_1',
      userIp: '9.9.9.9',
      userAgent: 'ua-test',
    });
    const user = JSON.parse(fetchMock.mock.calls[0][1].body).data[0].user;
    expect(user.email).toMatch(/^[a-f0-9]{64}$/); // sha256 hex of peter@example.com
    expect(user.phone).toMatch(/^[a-f0-9]{64}$/);  // sha256 of +12133734253 — key present, NOT phone_number
    expect(user.phone_number).toBeUndefined();
    expect(user.external_id).toMatch(/^[a-f0-9]{64}$/);
    expect(user.ip).toBe('9.9.9.9');   // raw, unhashed
    expect(user.user_agent).toBe('ua-test');
  });

  it('page block present with url (CLIENT_URL-based)', async () => {
    process.env.CLIENT_URL = 'https://app.learnrithm.com';
    await sendTikTokEvent({ eventName: 'ViewContent', userId: 'u1', eventId: 'e1' });
    const page = JSON.parse(fetchMock.mock.calls[0][1].body).data[0].page;
    expect(page.url).toMatch(/^https:\/\/app\.learnrithm\.com/);
  });

  it('properties: numeric value, currency, order_id; commerce fields omitted for non-commerce events', async () => {
    await sendTikTokEvent({ eventName: 'CompletePayment', value: 9.99, currency: 'USD', orderId: 'o1', userId: 'u1' });
    let props = JSON.parse(fetchMock.mock.calls[0][1].body).data[0].properties;
    expect(props.value).toBe(9.99);
    expect(props.currency).toBe('USD');
    expect(props.order_id).toBe('o1');

    await sendTikTokEvent({ eventName: 'Search', userId: 'u1', eventId: 'e2', searchString: 'calculus' });
    props = JSON.parse(fetchMock.mock.calls[1][1].body).data[0].properties;
    expect(props.value).toBeUndefined();
    expect(props.currency).toBeUndefined();
    expect(props.search_string).toBe('calculus');
  });

  it('event_id falls back to orderId, then to generated id', async () => {
    await sendTikTokEvent({ eventName: 'CompletePayment', value: 1, currency: 'USD', orderId: 'o9', userId: 'u1' });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).data[0].event_id).toBe('o9');
    await sendTikTokEvent({ eventName: 'ViewContent', userId: 'u1', eventId: 'custom-evt' });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).data[0].event_id).toBe('custom-evt');

    // Generated-id branch: neither eventId nor orderId supplied
    await sendTikTokEvent({ eventName: 'ViewContent', userId: 'u1' });
    expect(JSON.parse(fetchMock.mock.calls[2][1].body).data[0].event_id).toMatch(/^evt_u1_\d+$/);
  });

  it('test_event_code passed through when env set', async () => {
    process.env.TIKTOK_TEST_EVENT_CODE = 'TEST123';
    await sendTikTokEvent({ eventName: 'ViewContent', userId: 'u1', eventId: 'e1' });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).test_event_code).toBe('TEST123');
    delete process.env.TIKTOK_TEST_EVENT_CODE;
  });

  it('returns {success:false} without calling fetch when creds missing', async () => {
    delete process.env.TIKTOK_PIXEL_ID;
    const result = await sendTikTokEvent({ eventName: 'ViewContent', userId: 'u1', eventId: 'e1' });
    expect(result.success).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('treats non-zero code as failure', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ code: 40001, message: 'Invalid pixel' }),
    });
    const result = await sendTikTokEvent({ eventName: 'ViewContent', userId: 'u1', eventId: 'e1' });
    expect(result.success).toBe(false);
  });

  it('TIKTOK_EVENTS includes START_TRIAL and omits DOWNLOAD', () => {
    expect(TIKTOK_EVENTS.START_TRIAL).toBe('StartTrial');
    expect((TIKTOK_EVENTS as Record<string, string>).DOWNLOAD).toBeUndefined();
  });
});
