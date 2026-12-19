import prisma from "@/config/db/prisma";
import { isAdminSuspended, suspendedBody } from "@/utils/accountSuspension";
import { asyncWrapper } from "@/middleware/asyncWrapper";
import log from "@/utils/chalkLogger";
import {
  generateAuthTokens,
} from "@/utils/tokenUtils";
import { toUserInterface } from "@/utils/userUtils";
import { createOrUpdateContact } from "@/services/brevoService";
import { convertKitService } from "@/services/convertkit.service";
import { getUserCountryFromRequest } from "@/utils/locationUtils";
import { dispatchRegistrationEvent } from "@/services/adTracking";
import { notifyTelegramSignup } from "@/services/telegramSignupNotifier";
import bcrypt from "bcryptjs";
import { Request, Response } from "express";
import appleSignin from "apple-signin-auth";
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
  // No hardcoded fallbacks: a stale fallback secret here silently paired with
  // the current client ID and masked missing env config with Google
  // "invalid_client" errors that were hard to trace. Env or nothing.
  clientId: process.env.GOOGLE_CLIENT_ID || "",
  clientSecret: process.env.GOOGLE_CLIENT_SECRET || "",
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

      // Check if user exists (including archived accounts)
      const user = await prisma.user.findUnique({
        where: { email },
        select: {
          id: true,
          email: true,
          name: true,
          method: true,
          archived: true,
          archivedReason: true,
          createdAt: true,
        }
      });

      if (user) {
        if (isAdminSuspended(user)) {
          log.warn(`Attempted Google login with suspended account: ${email}`);
          return res.status(403).json(suspendedBody());
        }
        // Check if account was permanently deleted
        if (user.archived) {
          log.warn(`Attempted login with deleted Google account: ${email}`);
          return res.status(410).json({
            error: 'This account was permanently deleted.',
            code: 'ACCOUNT_PERMANENTLY_DELETED',
            suggestion: 'Please sign up with a different email address.',
          });
        }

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
            privacyPolicy: true,
            createdAt: new Date(),
            plan: 'free',
            // BUG-032: leave country null (schema default) — the background
            // IP-geo fill below sets it; never write the 'Unknown' sentinel.
          } as any,
        });

        // Non-blocking ad conversion tracking (consistent with email signup)
        dispatchRegistrationEvent({
          userId: newUser.id,
          userEmail: newUser.email,
          userIp: req.metadata?.ip,
          userAgent: req.metadata?.userAgent,
        }).catch(err => log.warn('[Google OAuth] Registration ad tracking failed:', err.message));

        // Non-blocking Telegram signup notification to the founder
        notifyTelegramSignup(newUser.id).catch(() => {});

        // Non-blocking country detection - update user country in background
        getUserCountryFromRequest(req)
          .then(detectedCountry => {
            if (detectedCountry) {
              log.info(`[Google OAuth] Background country detection: ${detectedCountry}`);
              // Update user country in background if detected
              prisma.user.update({
                where: { id: newUser.id },
                data: { country: detectedCountry }
              }).catch(err => log.warn('Failed to update user country:', err.message));
            }
          })
          .catch(err => log.warn('Country detection failed:', err.message));

        // Send welcome email
        await createOrUpdateContact({
          email: newUser.email,
          name: newUser.name,
          country: newUser.country || undefined,
          signupMethod: 'google',
        });
        // OAuth users are already verified by the provider, no need to send verification email
        await convertKitService.addSubscriberToNewsletter(newUser.email, newUser.name);

        const authData = await generateAuthTokens(newUser as any);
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
 * Updated for identity token verification approach
 */
export const appleOAuthHealthCheck = asyncWrapper(
  async (req: Request, res: Response) => {
    log.info('🔍 Apple OAuth health check requested');

    const healthStatus: any = {
      status: 'unknown',
      verificationMethod: 'identity_token_verification',
      configuration: {
        appId: {
          present: !!appleOAuthConfig.appId,
          value: appleOAuthConfig.appId ? `${appleOAuthConfig.appId.substring(0, 8)}...` : 'MISSING',
          prefix: appleOAuthConfig.appId?.substring(0, 3) || 'N/A',
          format: appleOAuthConfig.appId?.startsWith('com.') ? 'Bundle ID format' : 'Unknown format',
          isValid: appleOAuthConfig.appId?.startsWith('com.') || false
        },
        hasAppleSigninAuth: true, // apple-signin-auth package is installed
      },
      environmentVariables: {
        APPLE_APP_ID: !!process.env.APPLE_APP_ID,
        APPLE_APP_ID_VALUE: process.env.APPLE_APP_ID ? `${process.env.APPLE_APP_ID.substring(0, 8)}...` : 'MISSING'
      },
      requirements: {
        appIdRequired: true,
        description: 'Apple Sign-In now uses identity token verification, which only requires the App ID (bundle identifier). Team ID, Key ID, and private key are only needed for web-based OAuth flow.'
      },
      timestamp: new Date().toISOString()
    };

    // Check if required config is present (App ID is critical)
    const appIdConfigured = healthStatus.configuration.appId.present && healthStatus.configuration.appId.isValid;

    if (appIdConfigured) {
      healthStatus.status = 'configured';
      log.info('✅ Apple OAuth health check: configured', {
        appId: appleOAuthConfig.appId
      });
    } else {
      healthStatus.status = 'missing_configuration';
      healthStatus.errorDetails = {
        missingConfig: 'APPLE_APP_ID (bundle identifier) is required',
        description: 'Set APPLE_APP_ID environment variable to your app\'s bundle identifier (e.g., com.learnrithm.learnrithmai)'
      };
      log.error('❌ Apple OAuth health check: missing configuration');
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
      healthStatus.environmentVariables.GOOGLE_CLIENT_SECRET;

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
  appId: process.env.APPLE_APP_ID?.trim() || "com.learnrithm.learnrithmai",
  // Native iOS app redirect URI (bundle ID as URL scheme)
  iosRedirectUri: process.env.APPLE_REDIRECT_URI?.trim() || "com.learnrithm.learnrithmai://oauth/callback",
  // Web redirect URI for web OAuth authentication
  webRedirectUri: process.env.APPLE_WEB_REDIRECT_URI?.trim() || "https://app.learnrithm.com/api/v2/oauth/apple/callback",
  // Default redirect URI (fallback to web)
  redirectUri: process.env.APPLE_REDIRECT_URI?.trim() || "https://app.learnrithm.com/api/v2/oauth/apple/callback",
  teamId: process.env.APPLE_TEAM_ID?.trim() || "",
  keyId: process.env.APPLE_KEY_ID?.trim() || "",
  privateKey: process.env.APPLE_PRIVATE_KEY?.trim() || "",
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
 * Get Apple Sign In URL for frontend (not used for native iOS apps)
 * This endpoint is only needed for web-based Apple Sign-In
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

      log.info('Apple Auth URL generated (web flow)');
      res.json({ authUrl });
    } catch (error: any) {
      log.error('Error generating Apple auth URL:', error);
      res.status(500).json({ error: 'Failed to generate auth URL' });
    }
  });

/**
 * Handle Apple Sign In callback - OPTIMIZED VERSION
 * Updated to use identityToken verification instead of authorization code exchange
 */
export const handleAppleCallback = asyncWrapper(
  async (req: Request, res: Response) => {
    const startTime = Date.now();
    try {
      log.info('🍎 Apple OAuth callback initiated (identity token verification)');

      // Log request details
      const { identityToken, user: appleId, name: appleName, email: appleEmail } = req.body;
      log.info('Apple callback request data:', {
        hasIdentityToken: !!identityToken,
        tokenLength: identityToken?.length,
        hasAppleId: !!appleId,
        appleIdPrefix: appleId?.substring(0, 10) + '...',
        hasName: !!appleName,
        name: appleName,
        hasEmail: !!appleEmail,
        email: appleEmail?.substring(0, 10) + '...'
      });

      // Validate required fields
      if (!identityToken) {
        log.error('❌ Apple OAuth failed: No identity token provided');
        return res.status(400).json({
          error: 'Identity token is required',
          details: 'The identity token from Apple is missing from the request'
        });
      }

      if (!appleId) {
        log.error('❌ Apple OAuth failed: No Apple user ID provided');
        return res.status(400).json({
          error: 'Apple user ID is required',
          details: 'The Apple user identifier (user) is missing from the request'
        });
      }

      // Validate Apple OAuth configuration
      log.info('Apple OAuth config check:', {
        hasAppId: !!appleOAuthConfig.appId,
        appId: appleOAuthConfig.appId,
        hasTeamId: !!appleOAuthConfig.teamId,
        hasKeyId: !!appleOAuthConfig.keyId,
        hasPrivateKey: !!appleOAuthConfig.privateKey
      });

      if (!appleOAuthConfig.appId) {
        log.error('❌ Apple OAuth failed: Missing App ID (bundle identifier)');
        return res.status(500).json({
          error: 'Apple OAuth configuration error',
          details: 'APPLE_APP_ID (bundle identifier) is not configured'
        });
      }

      try {
        log.info('🔐 Verifying Apple identity token...');
        const verifyStart = Date.now();
        let applePayload;
        try {
          // Verify the identity token using Apple's public keys
          applePayload = await appleSignin.verifyIdToken(identityToken, {
            audience: appleOAuthConfig.appId, // Your bundle identifier
            ignoreExpiration: false,
          });
          log.info('✅ Apple identity token verified successfully:', {
            sub: applePayload.sub?.substring(0, 10) + '...',
            iss: applePayload.iss,
            aud: applePayload.aud,
            exp: new Date(Number(applePayload.exp) * 1000).toISOString(),
            verificationTime: `${Date.now() - verifyStart}ms`
          });
        } catch (verifyError: any) {
          log.error('❌ Apple identity token verification failed:', verifyError);
          return res.status(401).json({
            error: 'Invalid Apple identity token',
            details: verifyError.message
          });
        }

        // Verify that the sub (Apple user ID) matches what was sent from frontend
        if (applePayload.sub !== appleId) {
          log.error('❌ Apple OAuth failed: User ID mismatch', {
            frontendId: appleId?.substring(0, 10) + '...',
            tokenId: applePayload.sub?.substring(0, 10) + '...'
          });
          return res.status(400).json({
            error: 'Apple user ID mismatch',
            details: 'The Apple user ID from the identity token does not match the one provided'
          });
        }

        // Extract user data from Apple token
        const tokenEmail = applePayload.email?.toLowerCase();
        const tokenName = (applePayload as any).name; // Apple identity tokens may include name in first-time sign-in
        const isEmailPrivate = !tokenEmail || tokenEmail.includes('@privaterelay.appleid.com');

        log.info('Apple token data:', {
          hasEmail: !!tokenEmail,
          isPrivate: isEmailPrivate,
          email: tokenEmail || 'No email in token',
          hasName: !!tokenName,
          name: tokenName
        });

        // Normalize name (use frontend-provided name as fallback)
        const normalizedName = normalizeAppleName(appleName, tokenName);

        // SECURITY: the identity email comes ONLY from the cryptographically
        // verified Apple identity token. It previously preferred the raw
        // request body (`appleEmail || tokenEmail`), so any caller holding a
        // valid Apple identity token for THEIR OWN Apple ID could post a
        // victim's address and be matched + auto-linked into the victim's
        // account (the email below drives the findUnique and every
        // appleId-binding update). The client body `email` is a display hint
        // at most and is never used for identity matching, linking, or
        // account creation.
        if (appleEmail && tokenEmail && appleEmail.trim().toLowerCase() !== tokenEmail) {
          log.warn('[Apple OAuth] Client-supplied email ignored for identity (differs from verified token email)', {
            hasClientEmail: true,
            matchesToken: false
          });
        }
        const email = tokenEmail;
        const name = normalizedName || appleName;

        // Handle private email case
        if (!email) {
          log.info('📧 Apple sign in without email, user:', appleId);
          return res.status(202).json({
            needsEmail: true,
            appleId: appleId,
            name: name,
          });
        }

        log.info('👤 Checking for existing user by Apple ID:', appleId);
        // First check if user exists by Apple ID (for returning users)
        const existingUserCheck = Date.now();
        let user = await prisma.user.findFirst({
          where: { appleId: appleId },
          select: {
            id: true,
            email: true,
            name: true,
            method: true,
            archived: true,
            archivedReason: true,
            createdAt: true,
            appleId: true,
          }
        });
        log.info(`⏱️ User check took ${Date.now() - existingUserCheck}ms`);

        if (user) {
          if (isAdminSuspended(user)) {
            log.warn(`Attempted Apple login with suspended account: ${user.email}`);
            return res.status(403).json(suspendedBody());
          }
          // Check if account was permanently deleted
          if (user.archived) {
            log.warn(`Attempted login with deleted Apple account (by Apple ID): ${user.email}`);
            return res.status(410).json({
              error: 'This account was permanently deleted.',
              code: 'ACCOUNT_PERMANENTLY_DELETED',
              suggestion: 'Please sign up with a different email address.',
            });
          }

          log.info('✅ Found existing user by Apple ID:', {
            userId: user.id,
            email: user.email,
            name: user.name
          });

          // Update user's last login
          user = await prisma.user.update({
            where: { id: user.id },
            data: { lastLogin: new Date() }
          });

          const authData = await generateAuthTokens(user);
          const userInterface = toUserInterface(user);

          const totalTime = Date.now() - startTime;
          log.info('✅ Apple login successful for existing user:', {
            email: user.email,
            totalTime: `${totalTime}ms`,
            performance: totalTime < 2000 ? 'FAST' : totalTime < 4000 ? 'OK' : 'SLOW'
          });

          return res.json({
            success: "Login successful: " + userInterface.name + "!",
            userData: {
              user: userInterface,
              tokens: authData,
            },
            timing: {
              total: totalTime,
              database: 'included'
            }
          });
        }

        // If not found by Apple ID, check by email (for users who signed up previously)
        log.info('👤 Checking for existing user by email:', email);
        const emailCheckStart = Date.now();
        user = await prisma.user.findUnique({
          where: { email },
          select: {
            id: true,
            email: true,
            name: true,
            method: true,
            archived: true,
            archivedReason: true,
            createdAt: true,
            appleId: true,
          }
        });
        log.info(`⏱️ Email check took ${Date.now() - emailCheckStart}ms`);

        if (user) {
          if (isAdminSuspended(user)) {
            log.warn(`Attempted Apple login with suspended account: ${user.email}`);
            return res.status(403).json(suspendedBody());
          }
          // Check if account was permanently deleted
          if (user.archived) {
            log.warn(`Attempted login with deleted Apple account (by email): ${email}`);
            return res.status(410).json({
              error: 'This account was permanently deleted.',
              code: 'ACCOUNT_PERMANENTLY_DELETED',
              suggestion: 'Please sign up with a different email address.',
            });
          }

          log.info('✅ Found existing user by email:', {
            userId: user.id,
            email: user.email,
            method: user.method,
            hasAppleId: !!user.appleId
          });

          // User exists - check auth method
          const hasAppleAuth = user.method === 'apple';

          if (hasAppleAuth && !user.appleId) {
            // User has Apple auth but no appleId stored (migration case)
            log.info('🔄 Migrating user to store Apple ID:', { email, appleId });
            user = await prisma.user.update({
              where: { id: user.id },
              data: {
                appleId: appleId,
                lastLogin: new Date()
              }
            });

            const authData = await generateAuthTokens(user);
            const userInterface = toUserInterface(user);

            const totalTime = Date.now() - startTime;
            log.info('✅ Apple login successful for migrated user:', {
              email,
              totalTime: `${totalTime}ms`,
              performance: totalTime < 2000 ? 'FAST' : totalTime < 4000 ? 'OK' : 'SLOW'
            });

            return res.json({
              success: "Login successful: " + userInterface.name + "!",
              userData: {
                user: userInterface,
                tokens: authData,
              },
              timing: {
                total: totalTime,
                migration: 'included'
              }
            });
          } else if (hasAppleAuth && user.appleId) {
            // User exists with Apple auth - log them in
            log.info('🔐 Logging in existing Apple user:', email);
            user = await prisma.user.update({
              where: { id: user.id },
              data: { lastLogin: new Date() }
            });

            const authData = await generateAuthTokens(user);
            const userInterface = toUserInterface(user);

            const totalTime = Date.now() - startTime;
            log.info('✅ Apple login successful for existing user:', {
              email,
              totalTime: `${totalTime}ms`,
              performance: totalTime < 2000 ? 'FAST' : totalTime < 4000 ? 'OK' : 'SLOW'
            });

            return res.json({
              success: "Login successful: " + userInterface.name + "!",
              userData: {
                user: userInterface,
                tokens: authData,
              },
              timing: {
                total: totalTime,
                database: 'included'
              }
            });
          } else {
            // User exists but no Apple auth - automatically link Apple account and login
            log.info('🔄 Auto-linking Apple account to existing user:', { email, existingMethod: user.method, appleId });

            user = await prisma.user.update({
              where: { id: user.id },
              data: {
                appleId: appleId,
                lastLogin: new Date()
              }
            });

            const authData = await generateAuthTokens(user);
            const userInterface = toUserInterface(user);

            const totalTime = Date.now() - startTime;
            log.info('✅ Apple account auto-linked and login successful:', {
              email,
              totalTime: `${totalTime}ms`,
              performance: totalTime < 2000 ? 'FAST' : totalTime < 4000 ? 'OK' : 'SLOW'
            });

            return res.json({
              success: "Login successful: " + userInterface.name + "!",
              userData: {
                user: userInterface,
                tokens: authData,
              },
              timing: {
                total: totalTime,
                accountLinking: 'included'
              }
            });
          }
        }

        // New user - create account
        log.info('👤 Creating new Apple user account:', { email, appleId });

        const generatedPassword = Math.random().toString(36).slice(-12) + "Aa1!";
        const userName = name || "Apple User";

        // BUG-032: the country-detection block that used to sit here ran
        // BEFORE `const newUser = await prisma.user.create` below and hit a
        // TDZ race ("Cannot access 'newUser' before initialization") whenever
        // the geo promise resolved first, silently skipping the update. The
        // correctly-placed non-blocking fill further down (after create) does
        // this job — no pre-create duplicate needed.

        log.info('📝 Creating user with data:', {
          name: userName,
          email: email,
          appleId: appleId,
          method: 'apple',
        });

        const newUser = await prisma.user.create({
          data: {
            name: userName,
            email: email,
            password: await bcrypt.hash(generatedPassword, 10),
            appleId: appleId,
            image: null, // Apple doesn't provide profile picture by default
            method: 'apple',
            isVerified: true, // Apple emails are verified
            privacyPolicy: true,
            createdAt: new Date(),
            lastLogin: new Date(),
            plan: 'free',
            // BUG-032: leave country null (schema default) — the non-blocking
            // IP-geo fill further down sets it; never write the 'Unknown'
            // sentinel.
          },
        });

        log.info('✅ New user created:', {
          userId: newUser.id,
          email: newUser.email,
          appleId: newUser.appleId,
          creationTime: `${Date.now() - startTime}ms`
        });

        // Non-blocking ad conversion tracking (consistent with email signup)
        dispatchRegistrationEvent({
          userId: newUser.id,
          userEmail: newUser.email,
          userIp: req.metadata?.ip,
          userAgent: req.metadata?.userAgent,
        }).catch(err => log.warn('[Apple auth] Registration ad tracking failed:', err.message));

        // Non-blocking Telegram signup notification to the founder
        notifyTelegramSignup(newUser.id).catch(() => {});

        // Non-blocking country detection — the Apple path previously created
        // users with country 'Unknown' and NEVER updated it (the Google
        // blocks had this; Apple didn't).
        getUserCountryFromRequest(req)
          .then(detectedCountry => {
            if (detectedCountry) {
              log.info(`[Apple auth] Background country detection: ${detectedCountry}`);
              prisma.user
                .update({ where: { id: newUser.id }, data: { country: detectedCountry } })
                .catch((err: any) => log.warn('[Apple auth] Country update failed:', err.message));
            }
          })
          .catch((err: any) => log.warn('[Apple auth] Country detection failed:', err.message));

        // OPTIMIZATION: Make email services non-blocking - don't await them
        // Fire and forget - this saves 1-4 seconds from auth response time
        setImmediate(async () => {
          try {
            log.info('📧 [Background] Sending welcome email...');
            await createOrUpdateContact({
              email: newUser.email,
              name: newUser.name,
              country: newUser.country || undefined,
              signupMethod: 'apple',
            });

            // OAuth users are already verified by the provider, no need to send verification email
            await convertKitService.addSubscriberToNewsletter(newUser.email, newUser.name);
            log.info('✅ [Background] Welcome email and newsletter signup completed');
          } catch (emailError: any) {
            log.error('⚠️ [Background] Email services failed (continuing anyway):', emailError.message);
            // Don't fail the auth flow if email services fail
          }
        });

        const authData = await generateAuthTokens(newUser as any);
        const userInterface = toUserInterface(newUser);

        const totalTime = Date.now() - startTime;
        log.info('✅ New Apple user created and logged in successfully:', {
          email,
          totalTime: `${totalTime}ms`,
          performance: totalTime < 3000 ? 'FAST' : totalTime < 5000 ? 'OK' : 'SLOW'
        });

        res.json({
          success: "User " + userInterface.email + " created and logged in successfully!",
          userData: {
            user: userInterface,
            tokens: authData,
          },
          timing: {
            total: totalTime,
            verification: 'included'
          }
        });
      } catch (tokenError: any) {
        log.error('❌ Apple identity token verification failed:', {
          message: tokenError.message,
          name: tokenError.name,
          stack: tokenError.stack
        });
        return res.status(500).json({
          error: 'Apple identity token verification failed',
          details: tokenError.message || 'Failed to verify Apple identity token'
        });
      }
    } catch (error: any) {
      log.error('❌ Apple OAuth callback error:', {
        message: error.message,
        stack: error.stack,
        name: error.name,
        code: error.code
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
      // SECURITY: this endpoint previously issued session tokens for any
      // method:'apple' account given ONLY an email address — no Apple
      // credential was verified anywhere (accessToken/refreshToken were
      // destructured and never checked). That was the takeover leg of the
      // Apple OAuth chain. Login into an EXISTING account now requires a
      // verified Apple identity token bound to that account; a bare email can
      // only ever create a brand-new unverified account.
      const { appleId, email, name, identityToken } = req.body;

      if (!appleId || !email) {
        return res.status(400).json({ error: 'Apple ID and email are required' });
      }

      // Verify the Apple identity token when the client presents one.
      let verifiedSub: string | null = null;
      if (identityToken) {
        try {
          const payload = await appleSignin.verifyIdToken(identityToken, {
            audience: appleOAuthConfig.appId,
          });
          if (payload.sub !== appleId) {
            log.warn('[Apple private-email] identity token sub does not match body appleId');
            return res.status(401).json({ error: 'Apple user ID mismatch' });
          }
          verifiedSub = payload.sub;
        } catch (verifyError: any) {
          log.warn('[Apple private-email] identity token verification failed', {
            name: verifyError?.name
          });
          return res.status(401).json({ error: 'Invalid Apple identity token' });
        }
      }

      // Check if user already exists with this email and Apple method
      const existingUserByAppleId = await prisma.user.findFirst({
        where: {
          email: email.toLowerCase(),
          method: 'apple',
        },
      });

      if (existingUserByAppleId) {
        // Suspended or deleted accounts never get tokens.
        if (existingUserByAppleId.archived) {
          if (isAdminSuspended(existingUserByAppleId)) return res.status(403).json(suspendedBody());
          return res.status(410).json({
            error: 'This account was permanently deleted.',
            code: 'ACCOUNT_PERMANENTLY_DELETED',
            suggestion: 'Please sign up with a different email address.',
          });
        }
        // Logging into an existing account requires proof that the caller owns
        // the Apple ID bound to it. An email alone (even one that matches an
        // Apple-method account) must never yield tokens for that account.
        if (!verifiedSub) {
          log.warn('[Apple private-email] login attempt for existing account without verified Apple credential');
          return res.status(401).json({
            error: 'Apple identity token is required to sign in to an existing account.',
          });
        }
        const ownsAccount =
          !existingUserByAppleId.appleId || existingUserByAppleId.appleId === verifiedSub;
        if (!ownsAccount) {
          log.warn('[Apple private-email] verified Apple ID does not own the matched account');
          return res.status(403).json({ error: 'This Apple account is not linked to that email address.' });
        }

        // Bind the Apple ID if the account predates binding (migration case).
        let userToLogin = existingUserByAppleId;
        if (!existingUserByAppleId.appleId) {
          userToLogin = await prisma.user.update({
            where: { id: existingUserByAppleId.id },
            data: { appleId: verifiedSub, lastLogin: new Date() },
          });
        }

        // User verified - log them in
        const authData = await generateAuthTokens(userToLogin as any);
        const userInterface = toUserInterface(userToLogin);

        log.info('Apple login with private email for existing user (verified Apple ID)');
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

      // Detect country from IP
      const detectedCountry = await getUserCountryFromRequest(req);
      log.info(`[Apple Private Email] Country detection result: ${detectedCountry || 'Not detected'}`);

      const newUser = await prisma.user.create({
        data: {
          name: normalizedName,
          email: email.toLowerCase(),
          password: await bcrypt.hash(generatedPassword, 10),
          image: null,
          method: 'apple',
          isVerified: false, // Private email needs verification
          privacyPolicy: true,
          // Bind the Apple ID only when a verified identity token proves the
          // caller owns it. NOTE: account creation itself still works without
          // an identity token (the current mobile client does not send one on
          // this path) — that only ever yields a brand-new unverified account,
          // never access to an existing one. The client should pass
          // identityToken here so new accounts get bound to the Apple ID.
          ...(verifiedSub && { appleId: verifiedSub }),
          ...(detectedCountry && { country: detectedCountry }),
        } as any,
      });

      // Non-blocking Telegram signup notification to the founder
      notifyTelegramSignup(newUser.id).catch(() => {});

      // Send welcome email
      await createOrUpdateContact({
        email: newUser.email,
        name: newUser.name,
        country: newUser.country || undefined,
        signupMethod: 'apple',
      });
      // OAuth users are already verified by the provider, no need to send verification email
      await convertKitService.addSubscriberToNewsletter(newUser.email, newUser.name);

      const authData = await generateAuthTokens(newUser as any);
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
      const { userId: bodyUserId, provider } = req.body;
      // SECURITY: this route is mounted behind frontendSessionAuth. The target
      // account is the SESSION user's — the body userId (legacy) may only
      // restate it, and the route was previously open to any unauthenticated
      // caller flipping any account's auth method.
      const sessionUserId = (req as any).user?.id;
      if (!sessionUserId) {
        return res.status(401).json({ error: 'Authentication required' });
      }
      if (bodyUserId && bodyUserId !== sessionUserId) {
        return res.status(403).json({ error: 'Forbidden' });
      }
      const userId = sessionUserId;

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
      const { userId: bodyUserId, provider } = req.body;
      // SECURITY: session-owned target only (see linkSocialAccount) — this
      // route previously mutated any userId's auth method unauthenticated.
      const sessionUserId = (req as any).user?.id;
      if (!sessionUserId) {
        return res.status(401).json({ error: 'Authentication required' });
      }
      if (bodyUserId && bodyUserId !== sessionUserId) {
        return res.status(403).json({ error: 'Forbidden' });
      }
      const userId = sessionUserId;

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