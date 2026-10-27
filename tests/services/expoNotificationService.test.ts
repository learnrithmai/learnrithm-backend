import { describe, it, expect, beforeEach, vi } from 'vitest';
import { validateExpoToken, sendExpoNotification } from '@services/expoNotificationService';
import axios from 'axios';

// Mock axios
vi.mock('axios');

describe('validateExpoToken', () => {
  it('should validate correct Expo token format', () => {
    const validToken = 'ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]';
    expect(validateExpoToken(validToken)).toBe(true);
  });

  it('should reject invalid token formats', () => {
    const invalidTokens = [
      'invalid',
      'ExponentPushToken',
      'ExponentPushToken[too_short]',
      'WrongPrefix[xxxxxxxxxxxxxxxxxxxxxx]'
    ];

    invalidTokens.forEach(token => {
      expect(validateExpoToken(token)).toBe(false);
    });
  });
});

describe('sendExpoNotification', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should reject invalid token format', async () => {
    const result = await sendExpoNotification('invalid', 'Test', 'Message');
    expect(result.success).toBe(false);
    // dd test-fix: DeliveryResult dropped the ad-hoc `code` field — the
    // invalid-token branch now reports via status + errorMessage
    // (see sendExpoNotification in src/services/expoNotificationService.ts).
    expect(result.status).toBe('failed');
    expect(result.errorMessage).toBe('Invalid Expo token format');
  });

  it('should handle network errors gracefully', async () => {
    // Mock axios failure
    vi.spyOn(axios, 'post').mockRejectedValueOnce(new Error('Network error'));

    const result = await sendExpoNotification(
      'ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]',
      'Test',
      'Message'
    );

    expect(result.success).toBe(false);
    expect(result.retryable).toBe(true);
  });
});
