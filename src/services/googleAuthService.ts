// src/services/googleAuthService.ts
import log from '@/utils/chalkLogger';

/**
 * Exchange Google authorization code for access token
 * This is used for server-side OAuth flow (mobile apps)
 */
export async function exchangeGoogleCodeForTokens(code: string, redirectUriOverride?: string): Promise<{
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
}> {
  try {
    const clientId = process.env.GOOGLE_CLIENT_ID;
    const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
    // Native Google Sign-In codes (iOS/Android SDK) must be exchanged with an
    // EMPTY redirect_uri — the web callback default caused
    // redirect_uri_mismatch at Google's token endpoint.
    // Web server-flow callers (e.g. /auth/google-web-code) pass the exact
    // redirect_uri they used in the authorize request — Google rejects the
    // exchange otherwise.
    const redirectUri = redirectUriOverride ?? (process.env.GOOGLE_REDIRECT_URI ?? '');

    if (!clientId || !clientSecret) {
      throw new Error('Google OAuth credentials not configured');
    }

    log.info('Exchanging Google code for tokens...', {
      hasClientId: !!clientId,
      hasClientSecret: !!clientSecret,
      redirectUri
    });

    const response = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        code,
        grant_type: 'authorization_code',
        redirect_uri: redirectUri,
      }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      log.error('Failed to exchange Google code:', {
        status: response.status,
        statusText: response.statusText,
        errorText
      });
      throw new Error('Failed to exchange Google code');
    }

    const data = await response.json();

    log.info('Successfully exchanged Google code for tokens');

    return {
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      expires_in: data.expires_in,
    };
  } catch (error) {
    if (error instanceof Error) {
      log.error('Error exchanging Google code:', error.message);
      throw error;
    }
    throw new Error('Failed to exchange Google code');
  }
}

/**
 * Get Google user info using access token
 */
export async function getGoogleUserInfo(accessToken: string): Promise<{
  email: string;
  name: string;
  picture: string;
  verified_email: boolean;
}> {
  try {
    log.info('Getting Google user info...');

    const response = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    if (!response.ok) {
      const errorText = await response.text();
      log.error('Failed to get Google user info:', {
        status: response.status,
        statusText: response.statusText,
        errorText
      });
      throw new Error('Failed to get Google user info');
    }

    const data = await response.json();

    log.info('Successfully retrieved Google user info for:', data.email);

    return {
      email: data.email,
      name: data.name,
      picture: data.picture,
      verified_email: data.verified_email,
    };
  } catch (error) {
    if (error instanceof Error) {
      log.error('Error getting Google user info:', error.message);
      throw error;
    }
    throw new Error('Failed to get Google user info');
  }
}