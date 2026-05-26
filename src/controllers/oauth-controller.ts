import prisma from "@/config/db/prisma";
import { asyncWrapper } from "@/middleware/asyncWrapper";
import log from "@/utils/chalkLogger";
import {
  generateAuthTokens,
  generateAppleClientSecret,
} from "@/utils/tokenUtils";
import { toUserInterface } from "@/utils/userUtils";
import { createOrUpdateContact } from "@/services/brevoService";
import { convertKitService } from "@/services/convertkit.service";
import bcrypt from "bcryptjs";
import { Request, Response } from "express";
import axios from "axios";

// ────────────────────────────────────────────────────────────────
// GOOGLE OAUTH HANDLERS
// ────────────────────────────────────────────────────────────────

interface GoogleOAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export const googleOAuthConfig: GoogleOAuthConfig = {
  clientId: process.env.GOOGLE_CLIENT_ID || "290479659526-rf98v7p2fj24bglvso6br340gbvi7her.apps.googleusercontent.com",
  clientSecret: process.env.GOOGLE_CLIENT_SECRET || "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",
  redirectUri: process.env.GOOGLE_REDIRECT_URI || "https://app.learnrithm.com/api/auth/google/callback",
};

/**
 * Get Google OAuth URL for frontend
 */
export const getGoogleAuthUrl = asyncWrapper(
  async (req: Request, res: Response) => {
  try {
    const { state } = req.query;
    const scopes = ['email', 'profile'];

    const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?client_id=${googleOAuthConfig.clientId}&redirect_uri=${encodeURIComponent(googleOAuthConfig.redirectUri)}&response_type=code&scope=${encodeURIComponent(scopes.join(' '))}&state=${state || 'google_auth'}`;

    log.info('Google Auth URL generated');
    res.json({ authUrl });
  } catch (error: any) {
    log.error('Error generating Google auth URL:', error);
    res.status(500).json({ error: 'Failed to generate auth URL' });
  }
});

/**
 * Handle Google OAuth callback
 */
export const handleGoogleCallback = asyncWrapper(
  async (req: Request, res: Response) => {
  try {
    const { code } = req.query;

    if (!code) {
      return res.status(400).json({ error: 'Authorization code is required' });
    }

    // Exchange code for tokens
    const tokenResponse = await axios.post('https://oauth2.googleapis.com/token', {
      code: code,
      client_id: googleOAuthConfig.clientId,
      client_secret: googleOAuthConfig.clientSecret,
      redirect_uri: googleOAuthConfig.redirectUri,
      grant_type: 'authorization_code',
    });

    const { access_token, id_token } = tokenResponse.data;

    // Get user info from Google
    const userInfoResponse = await axios.get('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: { Authorization: `Bearer ${access_token}` },
    });

    const googleUser = userInfoResponse.data;
    const email = googleUser.email?.toLowerCase();

    // Check if user exists
    const user = await prisma.user.findUnique({
      where: { email },
    });

    if (user) {
      // User exists - check if they have Google auth
      const hasGoogleAuth = user.method === 'google';

      if (hasGoogleAuth) {
        // User already has Google linked - log them in
        const authData = await generateAuthTokens(user);
        const userInterface = toUserInterface(user);

        log.info(`Google login for existing user: ${email}`);
        return res.json({
          success: "Login successful: " + userInterface.name + "!",
          userData: {
            user: userInterface,
            tokens: authData,
          },
        });
      } else {
        // User exists but no Google auth - offer to link
        log.info(`User exists without Google auth: ${email}`);
        return res.status(409).json({
          error: 'Account with this email already exists. Please link your Google account in settings.',
          requiresAccountLinking: true,
          existingEmail: email,
        });
      }
    } else {
      // New user - create account
      const generatedPassword = Math.random().toString(36).slice(-12) + "Aa1!";

      // Get additional user info from Google token
      const decodedToken = parseJWT(id_token);
      const { given_name, family_name, picture } = decodedToken;

      const newUser = await prisma.user.create({
        data: {
          name: given_name && family_name ? `${given_name} ${family_name}` : googleUser.name,
          email: email,
          password: await bcrypt.hash(generatedPassword, 10),
          image: picture || googleUser.picture,
          method: 'google',
          isVerified: true,
        },
      });

      // Send welcome email
      await createOrUpdateContact({
        email: newUser.email,
        name: newUser.name,
        country: newUser.country || undefined,
        signupMethod: 'google',
      });
      // OAuth users are already verified by the provider, no need to send verification email
      await convertKitService.addSubscriberToNewsletter(newUser.email, newUser.name);

      const authData = await generateAuthTokens(newUser);
      const userInterface = toUserInterface(newUser);

      log.info(`New user created via Google: ${email}`);
      res.json({
        success: "User " + userInterface.email + " created and logged in successfully!",
        userData: {
          user: userInterface,
          tokens: authData,
        },
      });
    }
  } catch (error: any) {
    log.error('Google OAuth error:', error);
    res.status(500).json({ error: 'Google authentication failed' });
  }
});

// ────────────────────────────────────────────────────────────────
// APPLE OAUTH HANDLERS
// ────────────────────────────────────────────────────────────────

/**
 * Health check endpoint for Apple OAuth configuration
 */
export const appleOAuthHealthCheck = asyncWrapper(
  async (req: Request, res: Response) => {
    log.info('🔍 Apple OAuth health check requested');

    // Validate private key format
    const privateKey = process.env.APPLE_PRIVATE_KEY;
    const privateKeyValidation = {
      present: !!privateKey,
      length: privateKey?.length || 0,
      format: 'Unknown format',
      hasValidPEMHeaders: false,
      hasValidEndMarker: false,
      isValid: false
    };

    if (privateKey) {
      privateKeyValidation.format = privateKey.includes('BEGIN') ? 'PEM format' : 'Unknown format';
      privateKeyValidation.hasValidPEMHeaders = privateKey.includes('BEGIN PRIVATE KEY') || privateKey.includes('BEGIN RSA PRIVATE KEY');
      privateKeyValidation.hasValidEndMarker = privateKey.includes('END PRIVATE KEY') || privateKey.includes('END RSA PRIVATE KEY');
      privateKeyValidation.isValid = privateKeyValidation.hasValidPEMHeaders && privateKeyValidation.hasValidEndMarker;
    }

    const healthStatus = {
      status: 'unknown',
      configuration: {
        serviceId: {
          present: !!appleOAuthConfig.clientId,
          value: appleOAuthConfig.clientId ? `${appleOAuthConfig.clientId.substring(0, 8)}...` : 'MISSING',
          prefix: appleOAuthConfig.clientId?.substring(0, 3) || 'N/A',
          format: appleOAuthConfig.clientId?.startsWith('com.') ? 'Reverse domain format' : 'Unknown format'
        },
        appId: {
          present: !!appleOAuthConfig.appId,
          value: appleOAuthConfig.appId ? `${appleOAuthConfig.appId.substring(0, 8)}...` : 'MISSING',
          prefix: appleOAuthConfig.appId?.substring(0, 3) || 'N/A',
          format: appleOAuthConfig.appId?.startsWith('com.') ? 'Bundle ID format' : 'Unknown format'
        },
        redirectUri: {
          present: !!appleOAuthConfig.redirectUri,
          value: appleOAuthConfig.redirectUri || 'MISSING',
          isValid: appleOAuthConfig.redirectUri?.startsWith('https://') || false,
          matchesProduction: appleOAuthConfig.redirectUri?.includes('learnrithm.com') || false
        },
        teamId: {
          present: !!appleOAuthConfig.teamId,
          value: appleOAuthConfig.teamId ? `${appleOAuthConfig.teamId.substring(0, 8)}...` : 'MISSING',
          length: appleOAuthConfig.teamId?.length || 0,
          isValid: appleOAuthConfig.teamId?.length === 10 // Apple Team IDs are typically 10 characters
        },
        keyId: {
          present: !!appleOAuthConfig.keyId,
          value: appleOAuthConfig.keyId ? `${appleOAuthConfig.keyId.substring(0, 8)}...` : 'MISSING',
          length: appleOAuthConfig.keyId?.length || 0,
          isValid: appleOAuthConfig.keyId?.length === 10 // Apple Key IDs are typically 10 characters
        },
        privateKey: privateKeyValidation
      },
      environmentVariables: {
        APPLE_SERVICE_ID: !!process.env.APPLE_SERVICE_ID,
        APPLE_APP_ID: !!process.env.APPLE_APP_ID,
        APPLE_REDIRECT_URI: !!process.env.APPLE_REDIRECT_URI,
        APPLE_TEAM_ID: !!process.env.APPLE_TEAM_ID,
        APPLE_KEY_ID: !!process.env.APPLE_KEY_ID,
        APPLE_PRIVATE_KEY: {
          present: !!process.env.APPLE_PRIVATE_KEY,
          configured: process.env.APPLE_PRIVATE_KEY !== 'your_apple_private_key_here'
        }
      },
      clientSecretGeneration: 'not_tested',
      timestamp: new Date().toISOString()
    };

    // Check if all required config is present (at least service ID or app ID)
    const allConfigPresent =
      (healthStatus.configuration.serviceId.present || healthStatus.configuration.appId.present) &&
      healthStatus.configuration.redirectUri.present &&
      healthStatus.configuration.teamId.present &&
      healthStatus.configuration.teamId.isValid &&
      healthStatus.configuration.keyId.present &&
      healthStatus.configuration.keyId.isValid &&
      healthStatus.configuration.privateKey.present &&
      healthStatus.configuration.privateKey.isValid;

    if (allConfigPresent) {
      healthStatus.status = 'configured';
      try {
        // Test client secret generation
        const useServiceIdForTest = !healthStatus.configuration.appId.present && healthStatus.configuration.serviceId.present;
        log.info('🧪 Testing Apple client secret generation...', {
          target: useServiceIdForTest ? 'service_id' : 'app_id'
        });
        const clientSecret = generateAppleClientSecret(useServiceIdForTest);
        healthStatus.clientSecretGeneration = 'success';
        healthStatus.clientSecretLength = clientSecret.length;
        healthStatus.clientSecretTarget = useServiceIdForTest ? 'service_id' : 'app_id';
        log.info('✅ Apple client secret generation test passed');
      } catch (error: any) {
        healthStatus.clientSecretGeneration = 'failed';
        healthStatus.clientSecretError = error.message;
        healthStatus.status = 'misconfigured';
        healthStatus.errorDetails = {
          message: error.message,
          name: error.name,
          missingConfig: !healthStatus.environmentVariables.APPLE_SERVICE_ID && !healthStatus.environmentVariables.APPLE_APP_ID ? 'APPLE_SERVICE_ID or APPLE_APP_ID' :
                          !healthStatus.environmentVariables.APPLE_TEAM_ID ? 'APPLE_TEAM_ID' :
                          !healthStatus.environmentVariables.APPLE_KEY_ID ? 'APPLE_KEY_ID' :
                          !healthStatus.environmentVariables.APPLE_PRIVATE_KEY?.present ? 'APPLE_PRIVATE_KEY' :
                          'Unknown configuration issue'
        };
        log.error('❌ Apple client secret generation test failed:', error.message);
      }
    } else {
      healthStatus.status = 'missing_configuration';
    }

    log.info('Apple OAuth health check result:', healthStatus.status);
    res.json(healthStatus);
  }
);

/**
 * Health check endpoint for Google OAuth configuration
 */
export const googleOAuthHealthCheck = asyncWrapper(
  async (req: Request, res: Response) => {
    log.info('🔍 Google OAuth health check requested');

    const healthStatus = {
      status: 'unknown',
      configuration: {
        clientId: {
          present: !!googleOAuthConfig.clientId,
          value: googleOAuthConfig.clientId ? `${googleOAuthConfig.clientId.substring(0, 8)}...` : 'MISSING'
        },
        redirectUri: {
          present: !!googleOAuthConfig.redirectUri,
          value: googleOAuthConfig.redirectUri || 'MISSING',
          isValid: googleOAuthConfig.redirectUri?.startsWith('https://') || false
        }
      },
      environmentVariables: {
        GOOGLE_CLIENT_ID: !!process.env.GOOGLE_CLIENT_ID,
        GOOGLE_CLIENT_SECRET: !!process.env.GOOGLE_CLIENT_SECRET,
        GOOGLE_REDIRECT_URI: !!process.env.GOOGLE_REDIRECT_URI
      },
      timestamp: new Date().toISOString()
    };

    // Check if all required config is present
    const allConfigPresent =
      healthStatus.configuration.clientId.present &&
      healthStatus.configuration.redirectUri.present &&
      healthStatus.environmentVariables.GOOGLE_CLIENT_SECRET.present;

    if (allConfigPresent) {
      healthStatus.status = 'configured';
    } else {
      healthStatus.status = 'missing_configuration';
    }

    log.info('Google OAuth health check result:', healthStatus.status);
    res.json(healthStatus);
  }
);

export const appleOAuthConfig = {
  // Service ID for web-based OAuth authentication
  clientId: process.env.APPLE_SERVICE_ID?.trim() || "",
  // App ID (Bundle ID) for native iOS app authentication
  appId: process.env.APPLE_APP_ID?.trim() || "",
  // Native iOS app redirect URI (bundle ID as URL scheme)
  iosRedirectUri: process.env.APPLE_REDIRECT_URI?.trim() || "com.learnrithm.learnrithmai://oauth/callback",
  // Web redirect URI for web OAuth authentication
  webRedirectUri: process.env.APPLE_WEB_REDIRECT_URI?.trim() || "https://app.learnrithm.com/api/v2/oauth/apple/callback",
  // Default redirect URI (fallback to web)
  redirectUri: process.env.APPLE_REDIRECT_URI?.trim() || "https://app.learnrithm.com/api/v2/oauth/apple/callback",
  teamId: process.env.APPLE_TEAM_ID?.trim() || "",
  keyId: process.env.APPLE_KEY_ID?.trim() || "",
};

type AppleOAuthClientSelection = {
  clientId: string;
  useServiceId: boolean;
  reason: string;
  clientTypeRaw: string;
  isNativeUserAgent: boolean;
};

const resolveAppleOAuthClient = (req: Request): AppleOAuthClientSelection => {
  const clientTypeRaw = String(req.body?.clientType || req.body?.platform || "").toLowerCase();
  const userAgent = String(req.headers["user-agent"] || "").toLowerCase();
  const isNativeUserAgent = /cfnetwork|darwin|ios|iphone|ipad|ipod|learnrithmapp/.test(userAgent);

  const forceServiceId = ["web", "service", "service_id"].includes(clientTypeRaw);
  const forceAppId = ["native", "ios", "app", "app_id"].includes(clientTypeRaw);

  let useServiceId = true;
  let reason = "default";

  if (forceServiceId) {
    useServiceId = true;
    reason = "clientType=service";
  } else if (forceAppId) {
    useServiceId = false;
    reason = "clientType=app";
  } else {
    useServiceId = !isNativeUserAgent;
    reason = isNativeUserAgent ? "user-agent=native" : "user-agent=web";
  }

  const clientId = useServiceId ? appleOAuthConfig.clientId : appleOAuthConfig.appId;

  return {
    clientId,
    useServiceId,
    reason,
    clientTypeRaw,
    isNativeUserAgent,
  };
};

const normalizeAppleName = (rawName: unknown, fallbackName?: string): string => {
  if (typeof rawName === "string") {
    const trimmed = rawName.trim();
    return trimmed || fallbackName?.trim() || "Apple User";
  }

  if (rawName && typeof rawName === "object") {
    const nameObj = rawName as {
      givenName?: string;
      familyName?: string;
      middleName?: string;
      namePrefix?: string;
      nameSuffix?: string;
      nickname?: string;
    };
    const parts = [
      nameObj.namePrefix,
      nameObj.givenName,
      nameObj.middleName,
      nameObj.familyName,
      nameObj.nameSuffix,
    ].filter((part) => typeof part === "string" && part.trim().length > 0) as string[];

    if (parts.length > 0) {
      return parts.join(" ");
    }

    if (typeof nameObj.nickname === "string" && nameObj.nickname.trim()) {
      return nameObj.nickname.trim();
    }
  }

  return fallbackName?.trim() || "Apple User";
};

/**
 * Get Apple Sign In URL for frontend
 */
export const getAppleAuthUrl = asyncWrapper(
  async (req: Request, res: Response) => {
  try {
    const { state } = req.query;
    const scopes = ['name', 'email'];
    const authClientId = appleOAuthConfig.clientId || appleOAuthConfig.appId;

    if (!authClientId) {
      return res.status(500).json({
        error: 'Apple OAuth configuration error',
        details: 'Apple Service ID or App ID is required'
      });
    }

    const authUrl = `https://appleid.apple.com/auth/authorize?client_id=${authClientId}&redirect_uri=${encodeURIComponent(appleOAuthConfig.redirectUri)}&response_type=code&response_mode=query&scope=${encodeURIComponent(scopes.join(' '))}&state=${state || 'apple_auth'}`;

    log.info('Apple Auth URL generated');
    res.json({ authUrl });
  } catch (error: any) {
    log.error('Error generating Apple auth URL:', error);
    res.status(500).json({ error: 'Failed to generate auth URL' });
  }
});

/**
 * Handle Apple Sign In callback
 */
export const handleAppleCallback = asyncWrapper(
  async (req: Request, res: Response) => {
  try {
    log.info('🍎 Apple OAuth callback initiated');

    // Log request details
    const { code, name: appleName } = req.body;
    log.info('Apple callback request data:', {
      hasCode: !!code,
      codeLength: code?.length,
      hasName: !!appleName,
      name: appleName
    });

    // Validate Apple OAuth configuration
    log.info('Apple OAuth config check:', {
      hasServiceId: !!appleOAuthConfig.clientId,
      serviceIdPrefix: appleOAuthConfig.clientId?.substring(0, 10) + '...',
      hasAppId: !!appleOAuthConfig.appId,
      appIdPrefix: appleOAuthConfig.appId?.substring(0, 10) + '...',
      hasRedirectUri: !!appleOAuthConfig.redirectUri,
      redirectUri: appleOAuthConfig.redirectUri,
      hasTeamId: !!appleOAuthConfig.teamId,
      hasKeyId: !!appleOAuthConfig.keyId
    });

    if (!code) {
      log.error('❌ Apple OAuth failed: No authorization code provided');
      return res.status(400).json({
        error: 'Authorization code is required',
        details: 'The authorization code from Apple is missing from the request'
      });
    }

    // Validate required configuration (need at least service ID or app ID)
    if ((!appleOAuthConfig.clientId && !appleOAuthConfig.appId) || !appleOAuthConfig.redirectUri) {
      log.error('❌ Apple OAuth failed: Missing required configuration', {
        hasServiceId: !!appleOAuthConfig.clientId,
        hasAppId: !!appleOAuthConfig.appId,
        hasRedirectUri: !!appleOAuthConfig.redirectUri
      });
      return res.status(500).json({
        error: 'Apple OAuth configuration error',
        details: 'Required Apple OAuth credentials are not configured'
      });
    }

    const clientSelection = resolveAppleOAuthClient(req);
    log.info('Apple OAuth client selection:', {
      useServiceId: clientSelection.useServiceId,
      reason: clientSelection.reason,
      clientType: clientSelection.clientTypeRaw || 'auto',
      isNativeUserAgent: clientSelection.isNativeUserAgent,
    });

    if (!clientSelection.clientId) {
      const missingVariable = clientSelection.useServiceId ? 'APPLE_SERVICE_ID' : 'APPLE_APP_ID';
      log.error('❌ Apple OAuth failed: Missing client ID for selected flow', {
        missingVariable,
        useServiceId: clientSelection.useServiceId,
      });
      return res.status(500).json({
        error: 'Apple OAuth configuration error',
        details: `Missing ${missingVariable} for ${clientSelection.useServiceId ? 'web' : 'native'} Apple Sign-In`,
      });
    }

    const clientId = clientSelection.clientId;
    const useServiceId = clientSelection.useServiceId;

    try {
      log.info('🔑 Generating Apple client secret...', {
        target: useServiceId ? 'service_id' : 'app_id'
      });
      const clientSecret = generateAppleClientSecret(useServiceId);
      log.info('✅ Apple client secret generated successfully');
    } catch (secretError: any) {
      log.error('❌ Failed to generate Apple client secret:', secretError);
      return res.status(500).json({
        error: 'Apple client secret generation failed',
        details: secretError.message || 'Failed to generate JWT for Apple authentication'
      });
    }

    log.info('🔄 Exchanging authorization code for tokens...');
    let tokenResponse;
    try {
      const tokenParams = new URLSearchParams();
      tokenParams.append('code', code);
      tokenParams.append('client_id', clientId);
      tokenParams.append('client_secret', generateAppleClientSecret(useServiceId));
      tokenParams.append('grant_type', 'authorization_code');

      // For native iOS apps, use the bundle ID as redirect URI
      // For web apps, use the web redirect URI
      const redirectUri = useServiceId
        ? appleOAuthConfig.webRedirectUri
        : appleOAuthConfig.iosRedirectUri;

      tokenParams.append('redirect_uri', redirectUri);

      log.info('🔄 Apple token exchange parameters:', {
        clientId: clientId?.substring(0, 10) + '...',
        redirectUri: redirectUri?.substring(0, 30) + '...',
        useServiceId,
        isNative: !useServiceId
      });

      tokenResponse = await axios.post('https://appleid.apple.com/auth/token', tokenParams.toString(), {
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded'
        }
      });
      log.info('✅ Token exchange successful, response status:', tokenResponse.status);
    } catch (tokenError: any) {
      log.error('❌ Apple token exchange failed:', {
        message: tokenError.message,
        status: tokenError.response?.status,
        statusText: tokenError.response?.statusText,
        data: tokenError.response?.data,
        config: {
          url: tokenError.config?.url,
          method: tokenError.config?.method,
          clientId: clientId?.substring(0, 10) + '...',
          redirectUri: redirectUri?.substring(0, 30) + '...'
        }
      });
      return res.status(500).json({
        error: 'Apple token exchange failed',
        details: tokenError.response?.data?.error_description || tokenError.message,
        appleError: tokenError.response?.data?.error
      });
    }

    const { id_token, access_token, refresh_token } = tokenResponse.data;
    log.info('Token response received:', {
      hasIdToken: !!id_token,
      hasAccessToken: !!access_token,
      hasRefreshToken: !!refresh_token,
      idTokenLength: id_token?.length
    });

    if (!id_token) {
      log.error('❌ Apple OAuth failed: No ID token in response', tokenResponse.data);
      return res.status(500).json({
        error: 'Invalid Apple token response',
        details: 'ID token missing from Apple response'
      });
    }

    try {
      log.info('🔓 Decoding Apple ID token...');
      // Decode the ID token to get user info
      const decodedToken = parseJWT(id_token);
      log.info('✅ ID token decoded successfully:', {
        hasEmail: !!decodedToken.email,
        hasSub: !!decodedToken.sub,
        email: decodedToken.email?.substring(0, 10) + '...',
        sub: decodedToken.sub?.substring(0, 10) + '...'
      });

      // Handle Apple email privacy
      const email = decodedToken.email?.toLowerCase();
      const isEmailPrivate = !email || email.includes('@privaterelay.appleid.com');

      log.info('Email privacy check:', {
        hasEmail: !!email,
        isPrivate: isEmailPrivate,
        email: email || 'No email provided'
      });

      const normalizedName = normalizeAppleName(appleName, decodedToken.name);

      if (isEmailPrivate) {
        if (email) {
          const existingPrivateUser = await prisma.user.findUnique({
            where: { email },
          });

          if (existingPrivateUser && existingPrivateUser.method === 'apple') {
            log.info('🔐 Logging in existing Apple user with private relay email:', email);
            const authData = await generateAuthTokens(existingPrivateUser);
            const userInterface = toUserInterface(existingPrivateUser);

            return res.json({
              success: "Login successful: " + userInterface.name + "!",
              userData: {
                user: userInterface,
                tokens: authData,
              },
            });
          }
        }

        // For private emails, we'll need to ask for email later
        log.info('📧 Apple sign in with private email, user:', decodedToken.sub);
        return res.status(202).json({
          needsEmail: true,
          appleId: decodedToken.sub,
          name: normalizedName,
          accessToken: access_token,
          refreshToken: refresh_token
        });
      }

      log.info('👤 Checking for existing user with email:', email);
      // Check if user exists
      const user = await prisma.user.findUnique({
        where: { email },
      });

      if (user) {
        log.info('✅ Existing user found:', {
          userId: user.id,
          name: user.name,
          method: user.method,
          hasAppleAuth: user.method === 'apple'
        });

        // User exists - check if they have Apple auth
        const hasAppleAuth = user.method === 'apple';

        if (hasAppleAuth) {
          // User already has Apple linked - log them in
          log.info('🔐 Logging in existing Apple user:', email);
          const authData = await generateAuthTokens(user);
          const userInterface = toUserInterface(user);

          log.info('✅ Apple login successful for existing user:', email);
          return res.json({
            success: "Login successful: " + userInterface.name + "!",
            userData: {
              user: userInterface,
              tokens: authData,
            },
          });
        } else {
          // User exists but no Apple auth - offer to link
          log.info('⚠️ User exists without Apple auth:', { email, existingMethod: user.method });
          return res.status(409).json({
            error: 'Account with this email already exists. Please link your Apple account in settings.',
            requiresAccountLinking: true,
            existingEmail: email,
            existingMethod: user.method
          });
        }
      } else {
        log.info('👤 Creating new Apple user account for email:', email);

        // New user - create account
        const generatedPassword = Math.random().toString(36).slice(-12) + "Aa1!";
        const userName = normalizedName;

        log.info('📝 Creating user with data:', {
          name: userName,
          email: email,
          method: 'apple'
        });

        const newUser = await prisma.user.create({
          data: {
            name: userName,
            email: email,
            password: await bcrypt.hash(generatedPassword, 10),
            image: null, // Apple doesn't provide profile picture by default
            method: 'apple',
            isVerified: true, // Apple emails are verified
          },
        });

        log.info('✅ New user created:', { userId: newUser.id, email: newUser.email });

        try {
          // Send welcome email
          log.info('📧 Sending welcome email...');
          await createOrUpdateContact({
            email: newUser.email,
            name: newUser.name,
            country: newUser.country || undefined,
            signupMethod: 'apple',
          });

          // OAuth users are already verified by the provider, no need to send verification email
          await convertKitService.addSubscriberToNewsletter(newUser.email, newUser.name);
          log.info('✅ Welcome email and newsletter signup completed');
        } catch (emailError: any) {
          log.error('⚠️ Email services failed but continuing:', emailError.message);
          // Don't fail the auth flow if email services fail
        }

        const authData = await generateAuthTokens(newUser);
        const userInterface = toUserInterface(newUser);

        log.info('✅ New Apple user created and logged in successfully:', email);
        res.json({
          success: "User " + userInterface.email + " created and logged in successfully!",
          userData: {
            user: userInterface,
            tokens: authData,
          },
        });
      }
    } catch (tokenDecodeError: any) {
      log.error('❌ Failed to decode Apple ID token:', {
        message: tokenDecodeError.message,
        stack: tokenDecodeError.stack
      });
      return res.status(500).json({
        error: 'Apple ID token validation failed',
        details: tokenDecodeError.message
      });
    }
  } catch (error: any) {
    log.error('❌ Apple OAuth callback error:', {
      message: error.message,
      stack: error.stack,
      name: error.name,
      code: error.code,
      isAxiosError: error.isAxiosError,
      response: error.response?.data,
      config: error.config
    });

    res.status(500).json({
      error: 'Apple authentication failed',
      details: error.message,
      step: 'Unknown error in Apple OAuth flow'
    });
  }
});

/**
 * Handle Apple sign in with private email
 */
export const handleAppleWithPrivateEmail = asyncWrapper(
  async (req: Request, res: Response) => {
  try {
    const { appleId, email, name, accessToken, refreshToken } = req.body;

    if (!appleId || !email) {
      return res.status(400).json({ error: 'Apple ID and email are required' });
    }

    // Check if user already exists with this email and Apple method
    const existingUserByAppleId = await prisma.user.findFirst({
      where: {
        email: email.toLowerCase(),
        method: 'apple',
      },
    });

    if (existingUserByAppleId) {
      // User already signed up - log them in
      const authData = await generateAuthTokens(existingUserByAppleId);
      const userInterface = toUserInterface(existingUserByAppleId);

      log.info(`Apple login with private email for existing user: ${email}`);
      return res.json({
        success: "Login successful: " + userInterface.name + "!",
        userData: {
          user: userInterface,
          tokens: authData,
        },
      });
    }

    // Check if email already exists (for duplicate prevention)
    const existingUserByEmail = await prisma.user.findUnique({
      where: { email: email.toLowerCase() },
    });

    if (existingUserByEmail) {
      // Email exists but with different method - prevent duplicate
      log.info(`Duplicate email detected for Apple signup: ${email}`);
      return res.status(409).json({
        error: 'An account with this email already exists. Please sign in with your email or use a different method.',
        requiresDifferentMethod: true,
      });
    }

    // Create new user with private email
    const generatedPassword = Math.random().toString(36).slice(-12) + "Aa1!";

    const normalizedName = normalizeAppleName(name);

    const newUser = await prisma.user.create({
      data: {
        name: normalizedName,
        email: email.toLowerCase(),
        password: await bcrypt.hash(generatedPassword, 10),
        image: null,
        method: 'apple',
        isVerified: false, // Private email needs verification
      },
    });

    // Send welcome email
    await createOrUpdateContact({
      email: newUser.email,
      name: newUser.name,
      country: newUser.country || undefined,
      signupMethod: 'apple',
    });
    // OAuth users are already verified by the provider, no need to send verification email
    await convertKitService.addSubscriberToNewsletter(newUser.email, newUser.name);

    const authData = await generateAuthTokens(newUser);
    const userInterface = toUserInterface(newUser);

    log.info(`New user created via Apple with private email: ${email}`);
    res.json({
      success: "User " + userInterface.email + " created and logged in successfully!",
      userData: {
        user: userInterface,
        tokens: authData,
        requiresEmailVerification: true,
      },
    });
  } catch (error: any) {
    log.error('Apple private email error:', error);
    res.status(500).json({ error: 'Failed to create account with private email' });
  }
});

// ────────────────────────────────────────────────────────────────
// ACCOUNT LINKING
// ────────────────────────────────────────────────────────────────

/**
 * Link social account to existing email account
 */
export const linkSocialAccount = asyncWrapper(
  async (req: Request, res: Response) => {
  try {
    const { userId, provider } = req.body;

    const user = await prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Update user with social auth info
    if (provider === 'google') {
      await prisma.user.update({
        where: { id: userId },
        data: {
          method: 'google',
        },
      });
    } else if (provider === 'apple') {
      await prisma.user.update({
        where: { id: userId },
        data: {
          method: 'apple',
        },
      });
    }

    const userInterface = toUserInterface(user);

    log.info(`Social account linked: ${provider} for user: ${user.email}`);
    res.json({
      success: true,
      message: `${provider} account linked successfully`,
      user: userInterface,
    });
  } catch (error: any) {
    log.error('Account linking error:', error);
    res.status(500).json({ error: 'Failed to link social account' });
  }
});

/**
 * Unlink social account
 */
export const unlinkSocialAccount = asyncWrapper(
  async (req: Request, res: Response) => {
  try {
    const { userId, provider } = req.body;

    const user = await prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    const updateData: any = {};

    if (provider === 'google' || provider === 'apple') {
      updateData.method = 'normal';
    }

    await prisma.user.update({
      where: { id: userId },
      data: updateData,
    });

    const userInterface = toUserInterface(user);

    log.info(`Social account unlinked: ${provider} for user: ${user.email}`);
    res.json({
      success: true,
      message: `${provider} account unlinked successfully`,
      user: userInterface,
    });
  } catch (error: any) {
    log.error('Account unlinking error:', error);
    res.status(500).json({ error: 'Failed to unlink social account' });
  }
});

// ────────────────────────────────────────────────────────────────
// HELPER FUNCTIONS
// ────────────────────────────────────────────────────────

/**
 * Parse JWT token
 */
function parseJWT(token: string): any {
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new Error('Invalid token format');
  }

  const payload = parts[1];
  const decoded = Buffer.from(payload, 'base64').toString('utf8');
  return JSON.parse(decoded);
}