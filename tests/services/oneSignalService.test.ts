import { describe, it, expect, vi, beforeEach } from 'vitest';
import axios from 'axios';
import { registerExpoTokenWithOneSignal } from '@services/oneSignalService';

describe('registerExpoTokenWithOneSignal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should register Expo token with OneSignal', async () => {
    const mockResponse = { data: { id: 'onesignal_player_id' } };
    vi.spyOn(axios, 'post').mockResolvedValueOnce(mockResponse);

    const result = await registerExpoTokenWithOneSignal(
      'user_id',
      'ExponentPushToken[test123]',
      'ios'
    );

    expect(result.success).toBe(true);
    expect(axios.post).toHaveBeenCalledWith(
      'https://onesignal.com/api/v1/players',
      expect.objectContaining({
        app_id: 'test-app-id',
        device_type: 0,
        identifier: 'ExponentPushToken[test123]',
        external_user_id: 'user_id',
        notification_types: 1,
        tags: expect.objectContaining({
          platform: 'ios',
          token_source: 'expo_notifications',
          app: 'learnrithm',
          registered_at: expect.any(String)
        })
      }),
      expect.objectContaining({
        headers: expect.objectContaining({
          'Authorization': 'Basic test-rest-api-key',
          'Content-Type': 'application/json'
        })
      })
    );
  });

  it('should handle OneSignal API failures gracefully', async () => {
    vi.spyOn(axios, 'post').mockRejectedValueOnce(new Error('OneSignal API Error'));

    const result = await registerExpoTokenWithOneSignal('user_id', 'token', 'ios');

    expect(result.success).toBe(false);
    expect(result.error).toContain('OneSignal API Error');
  });
});
