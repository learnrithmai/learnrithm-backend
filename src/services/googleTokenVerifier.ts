// src/services/googleTokenVerifier.ts
/**
 * Google ID token verification service
 * Verifies Google ID tokens using Google's tokeninfo endpoint
 */

import { ENV } from '@/validations/envSchema';

export interface GoogleTokenInfo {
  iss: string;           // Issuer: accounts.google.com
  aud: string;           // Audience: Client ID
  sub: string;           // Subject: Google user ID
  email: string;         // User email
  email_verified: boolean; // Email verification status
  name: string;          // User display name
  picture?: string;      // Profile picture URL
  exp: number;           // Token expiration time
  given_name?: string;   // Given name
  family_name?: string;   // Family name
}

export interface GoogleUserInfo {
  googleId: string;
  email: string;
  name: string;
  picture: string | null;
  emailVerified: boolean;
}

/**
 * Verify Google ID token using Google's tokeninfo endpoint
 * @param idToken - Google ID token to verify
 * @returns Token information from Google
 * @throws Error if verification fails
 */
export async function verifyGoogleToken(idToken: string): Promise<GoogleTokenInfo> {
  try {
    const response = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${idToken}`);

    if (!response.ok) {
      if (response.status === 400) {
        throw new Error('Invalid Google ID token');
      } else if (response.status === 401) {
        throw new Error('Expired Google ID token');
      }
      throw new Error('Failed to verify Google token');
    }

    const tokenInfo: GoogleTokenInfo = await response.json();

    // Validate token structure
    if (!tokenInfo.iss || !tokenInfo.aud || !tokenInfo.sub) {
      throw new Error('Invalid token structure');
    }

    return tokenInfo;
  } catch (error) {
    if (error instanceof Error) {
      // Enhance error messages for network/DNS/SSL issues
      if (error.name === 'TypeError' && error.message.includes('fetch')) {
        throw new Error('Network connectivity issue - unable to reach Google servers. Check DNS and SSL configuration.');
      }
      throw error;
    }
    throw new Error('Failed to verify Google token');
  }
}

/**
 * Validate token audience matches our Google Client IDs
 * @param tokenInfo - Token information from verifyGoogleToken
 * @param validAudiences - Array of valid audience strings
 * @throws Error if audience doesn't match
 */
export function validateTokenAudience(tokenInfo: GoogleTokenInfo, validAudiences: string[]): void {
  if (!validAudiences.includes(tokenInfo.aud)) {
    throw new Error(`Token audience mismatch. Expected one of: ${validAudiences.join(', ')}, got: ${tokenInfo.aud}`);
  }
}

/**
 * Validate token issuer
 * @param tokenInfo - Token information from verifyGoogleToken
 * @throws Error if issuer is invalid
 */
export function validateTokenIssuer(tokenInfo: GoogleTokenInfo): void {
  // Google returns either 'accounts.google.com' or 'https://accounts.google.com'
  const validIssuers = ['accounts.google.com', 'https://accounts.google.com'];
  if (!validIssuers.includes(tokenInfo.iss)) {
    throw new Error(`Invalid token issuer: ${tokenInfo.iss}`);
  }
}

/**
 * Validate token expiration
 * @param tokenInfo - Token information from verifyGoogleToken
 * @throws Error if token is expired
 */
export function validateTokenExpiration(tokenInfo: GoogleTokenInfo): void {
  const currentTime = Math.floor(Date.now() / 1000);
  if (tokenInfo.exp < currentTime) {
    throw new Error('Google ID token has expired');
  }
}

/**
 * Extract user information from verified token
 * @param tokenInfo - Verified token information
 * @returns User information
 */
export function extractGoogleUserInfo(tokenInfo: GoogleTokenInfo): GoogleUserInfo {
  return {
    googleId: tokenInfo.sub,
    email: tokenInfo.email,
    name: tokenInfo.name,
    picture: tokenInfo.picture || null,
    emailVerified: tokenInfo.email_verified,
  };
}

/**
 * Get valid Google Client IDs from environment
 * @returns Array of valid Client IDs
 */
function getValidClientIds(): string[] {
  const clientIds = [
    ENV.GOOGLE_CLIENT_ID,
    ENV.GOOGLE_IOS_CLIENT_ID,
    ENV.GOOGLE_WEB_CLIENT_ID,
  ].filter((id): id is string => !!id); // Filter out undefined values

  // Debug logging
  console.log('🔍 Google Client IDs configuration:', {
    android: ENV.GOOGLE_CLIENT_ID ? '✅ Configured' : '❌ Missing',
    ios: ENV.GOOGLE_IOS_CLIENT_ID ? '✅ Configured' : '❌ Missing',
    web: ENV.GOOGLE_WEB_CLIENT_ID ? '✅ Configured' : '❌ Missing',
    totalFound: clientIds.length,
    clientIds: clientIds
  });

  return clientIds;
}

/**
 * Complete verification flow for Google ID token
 * @param idToken - Google ID token to verify
 * @returns Extracted user information
 * @throws Error if any verification step fails
 */
export async function verifyAndExtractGoogleToken(idToken: string): Promise<GoogleUserInfo> {
  // Verify token with Google
  const tokenInfo = await verifyGoogleToken(idToken);

  // Get valid Client IDs from environment
  const validClientIds = getValidClientIds();

  if (validClientIds.length === 0) {
    throw new Error('Google Client IDs not configured. Please set GOOGLE_CLIENT_ID, GOOGLE_IOS_CLIENT_ID, or GOOGLE_WEB_CLIENT_ID environment variables.');
  }

  // Validate token properties
  validateTokenAudience(tokenInfo, validClientIds);
  validateTokenIssuer(tokenInfo);
  validateTokenExpiration(tokenInfo);

  // Extract user information
  return extractGoogleUserInfo(tokenInfo);
}