/**
 * expoNotificationService tests.
 *
 * Verifies the canonical Expo sender contract:
 *  - validateExpoToken accepts/rejects the right shapes.
 *  - sendExpoNotification: single-token wrapper → DeliveryResult.
 *  - sendToDevices:
 *      • success ticket → SENT + providerTicketId
 *      • DeviceNotRegistered ticket → invalidDevice + FAILED
 *      • other ticket error → retryable FAILED
 *      • batch >100 → two POSTs
 *      • retry-then-success on a transient network failure
 *      • empty input + invalid-format tokens handled without a network call
 *  - fetchReceipts:
 *      • 'ok' → DELIVERED
 *      • error → FAILED
 *      • DeviceNotRegistered → invalidDevice
 *      • empty input → []
 *      • axios rejection → [] (never throws)
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';

// ─── mocks ───────────────────────────────────────────────────────────────────

vi.mock('axios', () => ({
  default: { post: vi.fn() }
}));

vi.mock('@/services/deviceService', () => ({
  getActiveDevices: vi.fn(),
  markDeviceInvalid: vi.fn()
}));

import axios from 'axios';
import { NOTIFICATION_CONFIG } from '@/notifications/constants';
import { NotificationStatus } from '@/notifications/constants';
import {
  validateExpoToken,
  sendExpoNotification,
  sendToDevices,
  fetchReceipts
} from '@/services/expoNotificationService';

// ─── harness ─────────────────────────────────────────────────────────────────

const mockPost = axios.post as unknown as Mock;

/** Build a valid Expo token carrying a unique suffix (≥20 inner chars). */
const makeToken = (suffix: string | number): string =>
  `ExponentPushToken[${'a'.repeat(20)}${suffix}]`;

beforeEach(() => {
  vi.clearAllMocks();
});

// ─── validateExpoToken ───────────────────────────────────────────────────────

describe('validateExpoToken', () => {
  it('accepts a well-formed token', () => {
    expect(validateExpoToken('ExponentPushToken[abcdefghijklmnopqrstuvwxyz123456]')).toBe(true);
  });

  it('rejects tokens missing the bracketed payload', () => {
    expect(validateExpoToken('ExponentPushToken')).toBe(false);
    expect(validateExpoToken('ExponentPushToken[]')).toBe(false);
  });

  it('rejects tokens with <20 inner chars or non-alphanumeric chars', () => {
    expect(validateExpoToken('ExponentPushToken[short]')).toBe(false); // too short
    expect(validateExpoToken('ExponentPushToken[has space here!!!!!]')).toBe(false); // space
    expect(validateExpoToken('ExponentPushToken[valid-but-dashes]')).toBe(false); // dash
  });

  it('rejects non-strings', () => {
    expect(validateExpoToken(undefined as unknown as string)).toBe(false);
    expect(validateExpoToken(null as unknown as string)).toBe(false);
    expect(validateExpoToken('' as string)).toBe(false);
  });
});

// ─── sendToDevices ─────────────────────────────────────────────────────────────

describe('sendToDevices', () => {
  it('returns an empty results array for empty/missing input', async () => {
    await expect(sendToDevices([], 'T', 'B')).resolves.toEqual({ results: [] });
    await expect(
      sendToDevices(undefined as unknown as string[], 'T', 'B')
    ).resolves.toEqual({ results: [] });
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('maps an "ok" ticket to SENT with the providerTicketId, aligned to token', async () => {
    const token = makeToken('ok1');
    mockPost.mockResolvedValueOnce({
      data: { data: [{ status: 'ok', id: 'ticket-123' }] }
    });

    const { results } = await sendToDevices([token], 'Title', 'Body');

    expect(mockPost).toHaveBeenCalledTimes(1);
    // Payload shape contract.
    const payload = mockPost.mock.calls[0][1];
    expect(payload).toMatchObject({
      to: [token],
      title: 'Title',
      body: 'Body',
      sound: 'default',
      priority: 'high',
      channelId: 'default'
    });
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      token,
      success: true,
      status: NotificationStatus.SENT,
      providerTicketId: 'ticket-123'
    });
  });

  it('flags invalidDevice for a DeviceNotRegistered ticket', async () => {
    const token = makeToken('dnr');
    mockPost.mockResolvedValueOnce({
      data: {
        data: [
          {
            status: 'error',
            message: '"ExponentPushToken[...]" is not a registered push notification recipient',
            details: { error: 'DeviceNotRegistered' }
          }
        ]
      }
    });

    const { results } = await sendToDevices([token], 'T', 'B');

    expect(results[0]).toMatchObject({
      token,
      success: false,
      status: NotificationStatus.FAILED,
      invalidDevice: true
    });
    // DeviceNotRegistered is NOT retryable at the ticket layer.
    expect(results[0].retryable).toBeUndefined();
  });

  it('marks non-DNR ticket errors as retryable', async () => {
    const token = makeToken('big');
    mockPost.mockResolvedValueOnce({
      data: { data: [{ status: 'error', message: 'MessageTooBig' }] }
    });

    const { results } = await sendToDevices([token], 'T', 'B');

    expect(results[0]).toMatchObject({
      success: false,
      status: NotificationStatus.FAILED,
      errorMessage: 'MessageTooBig',
      retryable: true
    });
    expect(results[0].invalidDevice).toBeUndefined();
  });

  it('batches into ≤100-token POSTs and preserves input order', async () => {
    // 150 valid tokens → 2 batches (100 + 50).
    const tokens = Array.from({ length: 150 }, (_, i) => makeToken(i));
    mockPost
      // first batch: 100 ok tickets
      .mockResolvedValueOnce({
        data: { data: Array.from({ length: 100 }, (_, i) => ({ status: 'ok', id: `b1-${i}` })) }
      })
      // second batch: 50 ok tickets
      .mockResolvedValueOnce({
        data: { data: Array.from({ length: 50 }, (_, i) => ({ status: 'ok', id: `b2-${i}` })) }
      });

    const { results } = await sendToDevices(tokens, 'T', 'B');

    expect(mockPost).toHaveBeenCalledTimes(2);
    // Each batch payload carries ≤100 tokens.
    expect(mockPost.mock.calls[0][1].to).toHaveLength(100);
    expect(mockPost.mock.calls[1][1].to).toHaveLength(50);
    // Results aligned to the original input order, all success.
    expect(results).toHaveLength(150);
    expect(results.every((r) => r.success)).toBe(true);
    // Spot-check alignment: first + last.
    expect(results[0].token).toBe(tokens[0]);
    expect(results[149].token).toBe(tokens[149]);
  });

  it('retries on a transient network failure then succeeds', async () => {
    vi.useFakeTimers();
    try {
      const token = makeToken('retry');
      mockPost
        .mockRejectedValueOnce(new Error('network timeout')) // attempt 1: transient
        .mockResolvedValueOnce({
          data: { data: [{ status: 'ok', id: 'ticket-after-retry' }] }
        }); // attempt 2: success

      const promise = sendToDevices([token], 'T', 'B');
      // Flush the retry backoff timer + any chained microtasks.
      await vi.advanceTimersByTimeAsync(NOTIFICATION_CONFIG.sendRetryBackoffMs + 100);
      const { results } = await promise;

      expect(mockPost).toHaveBeenCalledTimes(2);
      expect(results[0]).toMatchObject({
        token,
        success: true,
        status: NotificationStatus.SENT,
        providerTicketId: 'ticket-after-retry'
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns retryable FAILED results when every retry attempt fails', async () => {
    vi.useFakeTimers();
    try {
      // Suffix must be alphanumeric — a hyphen would fail validateExpoToken and
      // short-circuit before axios is ever called.
      const token = makeToken('alwaysfail');
      mockPost.mockRejectedValue(new Error('expo 503')); // every attempt fails

      const promise = sendToDevices([token], 'T', 'B');
      // Cover all backoff windows (initial + sendRetryMax retries).
      await vi.advanceTimersByTimeAsync(
        NOTIFICATION_CONFIG.sendRetryBackoffMs * (NOTIFICATION_CONFIG.sendRetryMax + 1) + 100
      );
      const { results } = await promise;

      // initial attempt + sendRetryMax retries
      expect(mockPost).toHaveBeenCalledTimes(NOTIFICATION_CONFIG.sendRetryMax + 1);
      expect(results[0]).toMatchObject({
        success: false,
        status: NotificationStatus.FAILED,
        errorMessage: 'expo 503',
        retryable: true
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('maps a top-level errors[] response to a retryable failure for all tokens', async () => {
    const t1 = makeToken('tl1');
    const t2 = makeToken('tl2');
    mockPost.mockResolvedValue({ data: { errors: ['Invalid credentials'] } });

    const { results } = await sendToDevices([t1, t2], 'T', 'B');

    expect(results).toHaveLength(2);
    expect(results[0].success).toBe(false);
    expect(results[0].retryable).toBe(true);
    expect(results[0].errorMessage).toContain('Invalid credentials');
    expect(results[1].success).toBe(false);
  });

  it('drops invalid-format tokens to a direct FAILED result (no network)', async () => {
    const good = makeToken('good');
    const bad = 'not-a-real-expo-token';
    mockPost.mockResolvedValueOnce({
      data: { data: [{ status: 'ok', id: 'ticket-good' }] }
    });

    const { results } = await sendToDevices([bad, good], 'T', 'B');

    // Only the valid token was sent.
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(mockPost.mock.calls[0][1].to).toEqual([good]);
    // Invalid-format token → FAILED, aligned to position 0.
    expect(results[0]).toMatchObject({
      token: bad,
      success: false,
      status: NotificationStatus.FAILED,
      errorMessage: 'Invalid Expo token format'
    });
    expect(results[1]).toMatchObject({ token: good, success: true });
  });
});

// ─── sendExpoNotification (single-token wrapper) ─────────────────────────────────

describe('sendExpoNotification', () => {
  it('returns a pure DeliveryResult (no token key) on success', async () => {
    mockPost.mockResolvedValueOnce({
      data: { data: [{ status: 'ok', id: 'ticket-single' }] }
    });

    const result = await sendExpoNotification(
      makeToken('single'),
      'Title',
      'Body',
      { foo: 'bar' }
    );

    // No `token` key leaks from the wrapper.
    expect(result).not.toHaveProperty('token');
    expect(result).toMatchObject({
      success: true,
      status: NotificationStatus.SENT,
      providerTicketId: 'ticket-single'
    });
    // Data payload forwarded.
    expect(mockPost.mock.calls[0][1].data).toMatchObject({ foo: 'bar' });
  });

  it('bails with a FAILED DeliveryResult on an invalid-format token (no network)', async () => {
    const result = await sendExpoNotification('junk', 'T', 'B');
    expect(result).toMatchObject({
      success: false,
      status: NotificationStatus.FAILED,
      errorMessage: 'Invalid Expo token format'
    });
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('surfaces a DeviceNotRegistered ticket as invalidDevice', async () => {
    mockPost.mockResolvedValueOnce({
      data: {
        data: [
          {
            status: 'error',
            message: 'not registered',
            details: { error: 'DeviceNotRegistered' }
          }
        ]
      }
    });

    const result = await sendExpoNotification(makeToken('gone'), 'T', 'B');
    expect(result.success).toBe(false);
    expect(result.invalidDevice).toBe(true);
    expect(result.status).toBe(NotificationStatus.FAILED);
  });
});

// ─── fetchReceipts ─────────────────────────────────────────────────────────────────

describe('fetchReceipts', () => {
  it('maps an "ok" receipt to DELIVERED', async () => {
    mockPost.mockResolvedValueOnce({
      data: { data: { tA: { status: 'ok' } } }
    });

    const results = await fetchReceipts(['tA']);

    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      ticketId: 'tA',
      success: true,
      status: NotificationStatus.DELIVERED
    });
  });

  it('maps a non-DNR error receipt to FAILED', async () => {
    mockPost.mockResolvedValueOnce({
      data: { data: { tB: { status: 'error', message: 'ReceiptError' } } }
    });

    const results = await fetchReceipts(['tB']);

    expect(results[0]).toMatchObject({
      ticketId: 'tB',
      success: false,
      status: NotificationStatus.FAILED,
      errorMessage: 'ReceiptError'
    });
    expect(results[0].invalidDevice).toBeUndefined();
  });

  it('maps a DeviceNotRegistered error receipt to invalidDevice', async () => {
    mockPost.mockResolvedValueOnce({
      data: {
        data: {
          tC: {
            status: 'error',
            message: 'recipient not registered',
            details: { error: 'DeviceNotRegistered' }
          }
        }
      }
    });

    const results = await fetchReceipts(['tC']);

    expect(results[0]).toMatchObject({
      ticketId: 'tC',
      success: false,
      status: NotificationStatus.FAILED,
      invalidDevice: true
    });
  });

  it('handles mixed receipts aligned to input order', async () => {
    mockPost.mockResolvedValueOnce({
      data: {
        data: {
          ok1: { status: 'ok' },
          err1: { status: 'error', message: 'blocked' }
        }
      }
    });

    const results = await fetchReceipts(['ok1', 'err1', 'missing1']);

    expect(results).toHaveLength(3);
    expect(results[0].status).toBe(NotificationStatus.DELIVERED);
    expect(results[1].status).toBe(NotificationStatus.FAILED);
    expect(results[1].errorMessage).toBe('blocked');
    // No receipt issued yet → FAILED 'No receipt'.
    expect(results[2]).toMatchObject({
      ticketId: 'missing1',
      success: false,
      status: NotificationStatus.FAILED
    });
  });

  it('returns [] for empty input without calling Expo', async () => {
    await expect(fetchReceipts([])).resolves.toEqual([]);
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('never throws — an axios rejection resolves to []', async () => {
    mockPost.mockRejectedValueOnce(new Error('expo 500'));
    await expect(fetchReceipts(['tX'])).resolves.toEqual([]);
  });

  it('posts { ids: [...] } to the receipts endpoint', async () => {
    mockPost.mockResolvedValueOnce({ data: { data: {} } });
    await fetchReceipts(['t1', 't2']);
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(mockPost.mock.calls[0][1]).toEqual({ ids: ['t1', 't2'] });
  });
});

describe('interactive categories', () => {
  it('lifts data.categoryIdentifier to the Expo categoryId field (and omits it otherwise)', async () => {
    const axiosMod = (await import('axios')).default as any;
    axiosMod.post.mockResolvedValue({ data: { data: [{ status: 'ok', id: 't' }] } });
    const token = 'ExponentPushToken[aaaaaaaaaaaaaaaaaaaaaa]';
    await sendToDevices([token], 'T', 'B', { type: 'qotd', categoryIdentifier: 'qotd' });
    expect(axiosMod.post.mock.calls.at(-1)[1]).toMatchObject({ categoryId: 'qotd', data: { type: 'qotd' } });
    await sendToDevices([token], 'T', 'B', { type: 'chat' });
    expect(axiosMod.post.mock.calls.at(-1)[1]).not.toHaveProperty('categoryId');
  });
});
