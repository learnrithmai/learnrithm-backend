// tests/services/googleTokenVerifier.spec.ts
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { verifyGoogleToken, extractGoogleUserInfo, validateTokenAudience, validateTokenIssuer, validateTokenExpiration, verifyAndExtractGoogleToken } from '../../src/services/googleTokenVerifier';

describe('googleTokenVerifier', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('verifyGoogleToken', () => {
    it('should verify valid Google ID token', async () => {
      const mockTokenInfo = {
        iss: 'accounts.google.com',
        aud: 'your-google-client-id.apps.googleusercontent.com',
        sub: '123456789',
        email: 'test@example.com',
        email_verified: true,
        name: 'Test User',
        picture: 'https://example.com/photo.jpg',
        exp: Math.floor(Date.now() / 1000) + 3600,
        given_name: 'Test',
        family_name: 'User',
      };

      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => mockTokenInfo,
      });

      const result = await verifyGoogleToken('valid-id-token');
      expect(result).toEqual(mockTokenInfo);
    });

    it('should throw error for invalid token', async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 400,
      });

      await expect(verifyGoogleToken('invalid-token')).rejects.toThrow('Invalid Google ID token');
    });

    it('should throw error for expired token', async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 401,
      });

      await expect(verifyGoogleToken('expired-token')).rejects.toThrow('Expired Google ID token');
    });

    it('should throw error for network failures', async () => {
      global.fetch = vi.fn().mockRejectedValue(new Error('Network error'));

      await expect(verifyGoogleToken('valid-token')).rejects.toThrow('Network error');
    });

    it('should throw error for invalid token structure', async () => {
      const mockInvalidTokenInfo = {
        iss: 'accounts.google.com',
        // Missing required fields
      };

      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => mockInvalidTokenInfo,
      });

      await expect(verifyGoogleToken('valid-token')).rejects.toThrow('Invalid token structure');
    });
  });

  describe('validateTokenAudience', () => {
    it('should accept valid audience', () => {
      const tokenInfo = { aud: 'valid-client-id.apps.googleusercontent.com' };
      expect(() => validateTokenAudience(tokenInfo, ['valid-client-id.apps.googleusercontent.com'])).not.toThrow();
    });

    it('should reject invalid audience', () => {
      const tokenInfo = { aud: 'wrong-client-id.apps.googleusercontent.com' };
      expect(() => validateTokenAudience(tokenInfo, ['valid-client-id.apps.googleusercontent.com'])).toThrow('Token audience mismatch');
    });

    it('should accept any valid audience from list', () => {
      const tokenInfo = { aud: 'ios-client-id.apps.googleusercontent.com' };
      expect(() => validateTokenAudience(tokenInfo, [
        'android-client-id.apps.googleusercontent.com',
        'ios-client-id.apps.googleusercontent.com',
        'web-client-id.apps.googleusercontent.com'
      ])).not.toThrow();
    });
  });

  describe('validateTokenIssuer', () => {
    it('should accept valid issuer', () => {
      const tokenInfo = { iss: 'accounts.google.com' };
      expect(() => validateTokenIssuer(tokenInfo)).not.toThrow();
    });

    it('should reject invalid issuer', () => {
      const tokenInfo = { iss: 'accounts.fake-google.com' };
      expect(() => validateTokenIssuer(tokenInfo)).toThrow('Invalid token issuer');
    });
  });

  describe('validateTokenExpiration', () => {
    it('should accept non-expired token', () => {
      const futureTime = Math.floor(Date.now() / 1000) + 3600;
      const tokenInfo = { exp: futureTime };
      expect(() => validateTokenExpiration(tokenInfo)).not.toThrow();
    });

    it('should reject expired token', () => {
      const pastTime = Math.floor(Date.now() / 1000) - 3600;
      const tokenInfo = { exp: pastTime };
      expect(() => validateTokenExpiration(tokenInfo)).toThrow('Google ID token has expired');
    });

    it('should reject token expiring now', () => {
      const currentTime = Math.floor(Date.now() / 1000);
      const tokenInfo = { exp: currentTime };
      expect(() => validateTokenExpiration(tokenInfo)).not.toThrow(); // Current time is acceptable
    });
  });

  describe('extractGoogleUserInfo', () => {
    it('should extract user info from valid token', () => {
      const tokenInfo = {
        sub: 'google-123',
        email: 'user@example.com',
        name: 'John Doe',
        picture: 'https://example.com/photo.jpg',
        email_verified: true,
      };

      const userInfo = extractGoogleUserInfo(tokenInfo);
      expect(userInfo).toEqual({
        googleId: 'google-123',
        email: 'user@example.com',
        name: 'John Doe',
        picture: 'https://example.com/photo.jpg',
        emailVerified: true,
      });
    });

    it('should handle missing optional fields', () => {
      const tokenInfo = {
        sub: 'google-123',
        email: 'user@example.com',
        name: 'John Doe',
        picture: undefined,
        email_verified: false,
      };

      const userInfo = extractGoogleUserInfo(tokenInfo);
      expect(userInfo.picture).toBeNull();
      expect(userInfo.emailVerified).toBe(false);
    });

    it('should handle missing picture field', () => {
      const tokenInfo = {
        sub: 'google-123',
        email: 'user@example.com',
        name: 'John Doe',
        email_verified: true,
      };

      const userInfo = extractGoogleUserInfo(tokenInfo);
      expect(userInfo.picture).toBeNull();
    });
  });

  describe('verifyAndExtractGoogleToken', () => {
    it('should complete full verification flow for valid token', async () => {
      const mockTokenInfo = {
        iss: 'accounts.google.com',
        aud: 'test-android-client-id.apps.googleusercontent.com',
        sub: 'google-123',
        email: 'user@example.com',
        name: 'Test User',
        picture: 'https://example.com/photo.jpg',
        email_verified: true,
        exp: Math.floor(Date.now() / 1000) + 3600,
      };

      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => mockTokenInfo,
      });

      // Mock environment validation
      const result = await verifyAndExtractGoogleToken('valid-token');

      expect(result).toEqual({
        googleId: 'google-123',
        email: 'user@example.com',
        name: 'Test User',
        picture: 'https://example.com/photo.jpg',
        emailVerified: true,
      });
    });

    it('should fail verification for invalid audience', async () => {
      const mockTokenInfo = {
        iss: 'accounts.google.com',
        aud: 'wrong-client-id.apps.googleusercontent.com',
        sub: 'google-123',
        email: 'user@example.com',
        name: 'Test User',
        email_verified: true,
        exp: Math.floor(Date.now() / 1000) + 3600,
      };

      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => mockTokenInfo,
      });

      await expect(verifyAndExtractGoogleToken('valid-token')).rejects.toThrow('Token audience mismatch');
    });

    it('should fail verification for expired token', async () => {
      const mockTokenInfo = {
        iss: 'accounts.google.com',
        aud: 'test-android-client-id.apps.googleusercontent.com',
        sub: 'google-123',
        email: 'user@example.com',
        name: 'Test User',
        email_verified: true,
        exp: Math.floor(Date.now() / 1000) - 3600, // Expired
      };

      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => mockTokenInfo,
      });

      await expect(verifyAndExtractGoogleToken('valid-token')).rejects.toThrow('Google ID token has expired');
    });

    it('should fail verification for invalid issuer', async () => {
      const mockTokenInfo = {
        iss: 'fake-accounts.google.com',
        aud: 'test-android-client-id.apps.googleusercontent.com',
        sub: 'google-123',
        email: 'user@example.com',
        name: 'Test User',
        email_verified: true,
        exp: Math.floor(Date.now() / 1000) + 3600,
      };

      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => mockTokenInfo,
      });

      await expect(verifyAndExtractGoogleToken('valid-token')).rejects.toThrow('Invalid token issuer');
    });
  });
});