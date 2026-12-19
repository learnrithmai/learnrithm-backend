// src/controllers/googleAuthController.ts
import { archivedRefusal, isAdminSuspended, suspendedBody } from "@/utils/accountSuspension";
import { Request, Response } from 'express';
import log from '@/utils/chalkLogger';
import { verifyAndExtractGoogleToken, GoogleUserInfo } from '@/services/googleTokenVerifier';
import prisma from '@/config/db/prisma';
import { generateAuthTokens } from '@/utils/tokenUtils';
import { exchangeGoogleCodeForTokens, getGoogleUserInfo } from '@/services/googleAuthService';
import { detectCountryFromIP, getUserCountryFromRequest } from '@/utils/locationUtils';
import { createOrUpdateContact } from '@/services/brevoService';
import { convertKitService } from '@/services/convertkit.service';
import { dispatchRegistrationEvent } from '@/services/adTracking';
import { notifyTelegramSignup } from '@/services/telegramSignupNotifier';

/**
 * Native Google Sign-In authentication
 * Verifies Google ID token and creates/retrieves user account
 */
export async function googleNativeAuth(req: Request, res: Response): Promise<void> {
  try {
    const { idToken } = req.body;

    if (!idToken) {
      res.status(400).json({ error: 'Google ID token is required' });
      return;
    }

    // Verify and extract user information from Google token
    const googleUser: GoogleUserInfo = await verifyAndExtractGoogleToken(idToken);

    log.info('🔵 Google user verified:', { email: googleUser.email, googleId: googleUser.googleId });

    // Check if user exists by Google ID
    let user = await prisma.user.findFirst({
      where: { googleId: googleUser.googleId },
    });

    if (user) {
      // Suspended or deleted accounts never get tokens.
      const refusal = archivedRefusal(user);
      if (refusal) {
        res.status(refusal.status).json(refusal.body);
        return;
      }
      // Existing user with this Google account - sign them in
      log.info('✅ Existing user found:', { userId: user.id, email: user.email });

      // Update last login
      user = await prisma.user.update({
        where: { id: user.id },
        data: { lastLogin: new Date() },
      });

      // Generate auth tokens
      const tokens = await generateAuthTokens(user as any);

      res.status(200).json({
        success: 'Google Sign-In successful',
        userData: { user, tokens },
      });
      return;
    }

    // Check if user exists by email (account linking scenario)
    user = await prisma.user.findUnique({
      where: { email: googleUser.email },
    });

    if (user) {
      // Suspended or deleted accounts are never linked or signed in.
      const refusal = archivedRefusal(user);
      if (refusal) {
        res.status(refusal.status).json(refusal.body);
        return;
      }
      // Email exists with different auth method - AUTO LINK Google account
      log.info('🔗 Auto-linking Google account to existing account:', {
        userId: user.id,
        email: user.email,
        currentMethod: user.method,
        googleId: googleUser.googleId,
      });

      // Check if Google account is already linked to avoid conflicts
      if (user.googleId && user.googleId !== googleUser.googleId) {
        log.warn('⚠️ User already has a different Google account linked:', {
          existingGoogleId: user.googleId,
          newGoogleId: googleUser.googleId,
        });
        res.status(409).json({
          error: 'This account is already linked to a different Google account',
          details: 'Please sign in with the original Google account or contact support',
        });
        return;
      }

      // Auto-link Google account to existing user
      const updatedUser = await prisma.user.update({
        where: { id: user.id },
        data: {
          googleId: googleUser.googleId,
          // Update profile picture if user doesn't have one or Google has a better one
          image: googleUser.picture || user.image,
          // Update name if user doesn't have one set
          name: user.name || googleUser.name,
          // Update last login
          lastLogin: new Date().toISOString(),
        },
      });

      log.info('✅ Google account auto-linked successfully:', {
        userId: updatedUser.id,
        email: updatedUser.email,
        googleId: updatedUser.googleId,
      });

      // Generate auth tokens for the linked account
      const tokens = await generateAuthTokens(updatedUser as any);

      res.status(200).json({
        success: 'Google account linked successfully',
        message: `Your Google account has been linked to your existing ${updatedUser.method} account`,
        userData: { user: updatedUser, tokens },
      });
      return;
    }

    // Create new user with Google account
    log.info('🆕 Creating new user with Google account');

    const newUser = await prisma.user.create({
      data: {
        email: googleUser.email,
        name: googleUser.name,
        method: 'google',
        googleId: googleUser.googleId,
        image: googleUser.picture,
        isVerified: true,
        // BUG-032: leave country null (schema default) — the background IP-geo
        // fill below sets it; never write the 'Unknown' sentinel.
        lastLogin: new Date(),
        createdAt: new Date(),
        plan: 'free',
      },
    });

    // Non-blocking country detection - create user first, update country in
    // background AFTER create (previously this ran BEFORE create and hit a
    // TDZ race: "Cannot access 'newUser' before initialization" whenever the
    // geo promise resolved first, silently skipping the update).
    getUserCountryFromRequest(req)
      .then(detectedCountry => {
        if (detectedCountry) {
          log.info(`[Google native auth] Background country detection: ${detectedCountry}`);
          // Update user country in background if detected
          prisma.user.update({
            where: { id: newUser.id },
            data: { country: detectedCountry }
          }).catch(err => log.warn('Failed to update user country:', err.message));
        }
      })
      .catch(err => log.warn('Country detection failed:', err.message));

    // Non-blocking ad conversion tracking (consistent with email signup)
    dispatchRegistrationEvent({
      userId: newUser.id,
      userEmail: newUser.email,
      userIp: req.metadata?.ip,
      userAgent: req.metadata?.userAgent,
    }).catch(err => log.warn('[Google native auth] Registration ad tracking failed:', err.message));

    // Non-blocking Telegram signup notification to the founder
    notifyTelegramSignup(newUser.id).catch(() => {});

    log.info('✅ New user created:', { userId: newUser.id, email: newUser.email });

    // Non-blocking email services - sync contact to Brevo and ConvertKit in background
    setImmediate(async () => {
      try {
        log.info('📧 [Background] Syncing Google user to email providers...');
        await createOrUpdateContact({
          email: newUser.email,
          name: newUser.name,
          country: newUser.country || undefined,
          signupMethod: 'google',
        });

        await convertKitService.addSubscriberToNewsletter(newUser.email, newUser.name);
        log.info('✅ [Background] Google user synced to email providers');
      } catch (emailError: any) {
        log.warn('⚠️ [Background] Email provider sync failed (continuing anyway):', emailError.message);
      }
    });

    // Generate auth tokens
    const tokens = await generateAuthTokens(newUser as any);

    res.status(201).json({
      success: 'Google Sign-In successful',
      userData: { user: newUser, tokens },
    });
  } catch (error) {
    // Enhanced error logging
    if (error instanceof Error) {
      log.error('❌ Google native auth error:', {
        message: error.message,
        stack: error.stack,
        name: error.name,
      });

      if (error.message.includes('Invalid Google ID token')) {
        res.status(401).json({ error: 'Invalid Google ID token' });
        return;
      }
      if (error.message.includes('expired')) {
        res.status(401).json({ error: 'Google ID token has expired' });
        return;
      }
      if (error.message.includes('audience')) {
        res.status(403).json({ error: 'Token verification failed' });
        return;
      }
      if (error.message.includes('Google Client IDs not configured')) {
        res.status(500).json({ error: 'Google authentication not properly configured' });
        return;
      }
      if (error.message.includes('Failed to verify Google token') || error.message.includes('fetch')) {
        log.error('Network/SSL error calling Google API:', error.message);
        res.status(503).json({
          error: 'Unable to connect to Google services',
          details: 'Network/SSL configuration issue',
        });
        return;
      }

      res.status(500).json({
        error: 'Google Sign-In failed',
        details: error.message,
      });
    } else {
      log.error('❌ Unknown Google native auth error:', error);
      res.status(500).json({ error: 'Google Sign-In failed' });
    }
  }
}

/**
 * Link Google account to existing user account
 */
export async function linkGoogleAccount(req: Request, res: Response): Promise<void> {
  try {
    const { idToken } = req.body;
    const userId = req.user?.id; // From auth middleware

    if (!idToken) {
      res.status(400).json({ error: 'Google ID token is required' });
      return;
    }

    if (!userId) {
      res.status(401).json({ error: 'User authentication required' });
      return;
    }

    // Verify and extract user information from Google token
    const googleUser: GoogleUserInfo = await verifyAndExtractGoogleToken(idToken);

    log.info('🔗 Linking Google account:', { userId, googleEmail: googleUser.email });

    // Get current user
    const user = await prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    // Check if Google account is already linked to another user
    const existingGoogleUser = await prisma.user.findFirst({
      where: { googleId: googleUser.googleId },
    });

    if (existingGoogleUser && existingGoogleUser.id !== userId) {
      res.status(409).json({ error: 'Google account is already linked to another account' });
      return;
    }

    // Link Google account to current user
    const updatedUser = await prisma.user.update({
      where: { id: userId },
      data: {
        googleId: googleUser.googleId,
        image: googleUser.picture || user.image,
      },
    });

    log.info('✅ Google account linked successfully:', { userId, googleId: googleUser.googleId });

    res.status(200).json({
      success: 'Google account linked successfully',
      user: updatedUser,
    });
  } catch (error) {
    if (error instanceof Error) {
      log.error('❌ Link Google account error:', {
        message: error.message,
        stack: error.stack,
      });

      if (error.message.includes('Invalid Google ID token')) {
        res.status(401).json({ error: 'Invalid Google ID token' });
        return;
      }
      if (error.message.includes('Google Client IDs not configured')) {
        res.status(500).json({ error: 'Google authentication not properly configured' });
        return;
      }
      if (error.message.includes('Failed to verify Google token') || error.message.includes('fetch')) {
        log.error('Network/SSL error calling Google API:', error.message);
        res.status(503).json({
          error: 'Unable to connect to Google services',
          details: 'Network/SSL configuration issue',
        });
        return;
      }

      res.status(500).json({
        error: 'Failed to link Google account',
        details: error.message,
      });
    } else {
      log.error('❌ Unknown link Google account error:', error);
      res.status(500).json({ error: 'Failed to link Google account' });
    }
  }
}

/**
 * Unlink Google account from user account
 */
export async function unlinkGoogleAccount(req: Request, res: Response): Promise<void> {
  try {
    const { userId } = req.body;
    const authenticatedUserId = req.user?.id; // From auth middleware

    if (!userId) {
      res.status(400).json({ error: 'User ID is required' });
      return;
    }

    if (!authenticatedUserId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    // Users can only unlink their own accounts
    if (userId !== authenticatedUserId) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }

    // Get current user
    const user = await prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    // Check if user has password backup
    if (!(user as any).password && user.method === 'google') {
      res.status(400).json({
        error: 'Cannot unlink Google account without password backup. Please set a password first.',
      });
      return;
    }

    // Unlink Google account
    const updatedUser = await prisma.user.update({
      where: { id: userId },
      data: {
        googleId: null,
        method: (user as any).password ? 'normal' : user.method,
      },
    });

    log.info('✅ Google account unlinked successfully:', { userId });

    res.status(200).json({
      success: 'Google account unlinked successfully',
      user: updatedUser,
    });
  } catch (error) {
    log.error('❌ Unlink Google account error:', error);
    res.status(500).json({ error: 'Failed to unlink Google account' });
  }
}

/**
 * Handle Google Sign-In with server authorization code (mobile apps)
 * This method exchanges the server auth code for tokens and authenticates the user
 */
export async function googleServerAuthCodeAuth(req: Request, res: Response): Promise<void> {
  try {
    const { code } = req.body;

    if (!code) {
      res.status(400).json({ error: 'Google server authorization code is required' });
      return;
    }

    log.info('🔵 Google server auth code received, exchanging for tokens...');

    // Exchange the authorization code for access token
    const tokenResponse = await exchangeGoogleCodeForTokens(code);
    const accessToken = tokenResponse.access_token;

    if (!accessToken) {
      log.error('❌ Failed to get access token from authorization code');
      res.status(401).json({ error: 'Failed to exchange authorization code for access token' });
      return;
    }

    // Get user info from Google using the access token
    const googleUser = await getGoogleUserInfo(accessToken);
    const googleEmail = googleUser.email?.toLowerCase();
    const googleName = googleUser.name;
    const googlePicture = googleUser.picture;
    const googleVerified = googleUser.verified_email;

    if (!googleEmail || !googleVerified) {
      log.error('❌ Google email not verified or missing');
      res.status(400).json({ error: 'Email not verified or missing' });
      return;
    }

    log.info('🔵 Google user verified via server auth code:', { email: googleEmail });

    // Check if user exists by email
    let user = await prisma.user.findUnique({
      where: { email: googleEmail },
    });

    if (user) {
      // Existing user found
      log.info('✅ Existing user found:', { userId: user.id, email: user.email, method: user.method });

      // Check if user account is disabled/archived
      if (isAdminSuspended(user)) {
        res.status(403).json({ ...suspendedBody(), requiresAccountLinking: false });
        return;
      }
      if (user.archived) {
        log.warn('⚠️ Google server auth: Account disabled for', googleEmail);
        res.status(403).json({
          error: 'Account disabled. Please contact support@learnrithm.com',
          requiresAccountLinking: false,
          existingEmail: 'support@learnrithm.com'
        });
        return;
      }

      if (user.method === 'google') {
        // Existing Google user - sign them in and update lastLogin
        log.info('✅ Signing in existing Google user');
        user = await prisma.user.update({
          where: { email: googleEmail },
          data: {
            lastLogin: new Date().toISOString(),
            image: googlePicture || user.image,
          }
        });
      } else if (user.method === 'normal') {
        // User signed up with email/password - they need to link Google account
        log.info('🔗 Email user needs to link Google account');
        res.status(409).json({
          error: 'Account with this email already exists. Please link your Google account in settings.',
          requiresAccountLinking: true,
          existingEmail: googleEmail
        });
        return;
      } else {
        // User used another OAuth provider (Apple, etc.) - auto-link Google account
        log.info('🔗 Auto-linking Google account to existing', user.method, 'user');
        user = await prisma.user.update({
          where: { email: googleEmail },
          data: {
            method: 'google',
            image: googlePicture || user.image,
            lastLogin: new Date().toISOString(),
          }
        });
        log.info('✅ Google account auto-linked successfully to existing', user.method, 'user');
      }
    } else {
      // Create new user with Google
      log.info('🆕 Creating new user with Google (server auth code)');

      const newUser = await prisma.user.create({
        data: {
          email: googleEmail,
          name: googleName,
          image: googlePicture,
          method: 'google',
          isVerified: true,
          privacyPolicy: false,
          password: null,
          plan: 'free',
          lastLogin: new Date().toISOString(),
          // BUG-032: leave country null (schema default) — the background
          // IP-geo fill below sets it; never write the 'Unknown' sentinel.
          createdAt: new Date().toISOString(),
        },
      });

      // Non-blocking country detection - create user first, update country in
      // background AFTER create (previously this ran BEFORE create and hit a
      // TDZ race: "Cannot access 'newUser' before initialization" whenever the
      // geo promise resolved first, silently skipping the update).
      getUserCountryFromRequest(req)
        .then(detectedCountry => {
          if (detectedCountry) {
            log.info(`[Google server auth code] Background country detection: ${detectedCountry}`);
            // Update user country in background if detected
            prisma.user.update({
              where: { id: newUser.id },
              data: { country: detectedCountry }
            }).catch(err => log.warn('Failed to update user country:', err.message));
          }
        })
        .catch(err => log.warn('Country detection failed:', err.message));

      user = newUser;
      // Non-blocking ad conversion tracking (consistent with email signup)
      dispatchRegistrationEvent({
        userId: newUser.id,
        userEmail: newUser.email,
        userIp: req.metadata?.ip,
        userAgent: req.metadata?.userAgent,
      }).catch(err => log.warn('[Google OAuth] Registration ad tracking failed:', err.message));

      // Non-blocking Telegram signup notification to the founder
      notifyTelegramSignup(newUser.id).catch(() => {});

      log.info('✅ New user created:', { userId: user.id, email: user.email });

      // Non-blocking email services - sync contact to Brevo and ConvertKit in background
      setImmediate(async () => {
        if (!user) return;
        try {
          log.info('📧 [Background] Syncing Google user to email providers...');
          await createOrUpdateContact({
            email: user.email,
            name: user.name,
            country: user.country || undefined,
            signupMethod: 'google',
          });

          await convertKitService.addSubscriberToNewsletter(user.email, user.name);
          log.info('✅ [Background] Google user synced to email providers');
        } catch (emailError: any) {
          log.warn('⚠️ [Background] Email provider sync failed (continuing anyway):', emailError.message);
        }
      });
    }

    // Generate auth tokens
    const tokens = await generateAuthTokens(user as any);

    res.status(200).json({
      success: 'Google Sign-In successful',
      userData: { user, tokens },
    });

    log.info('✅ Google server auth code authentication successful for', googleEmail);

  } catch (error) {
    // Enhanced error logging
    if (error instanceof Error) {
      log.error('❌ Google server auth code error:', {
        message: error.message,
        stack: error.stack,
        name: error.name,
      });

      if (error.message.includes('Failed to exchange Google code')) {
        res.status(401).json({ error: 'Failed to exchange authorization code. Please try again.' });
        return;
      }
      if (error.message.includes('Failed to get Google user info')) {
        res.status(401).json({ error: 'Failed to get user information from Google. Please try again.' });
        return;
      }
      if (error.message.includes('Google OAuth credentials not configured')) {
        res.status(500).json({ error: 'Google authentication not properly configured' });
        return;
      }

      res.status(500).json({
        error: 'Google Sign-In failed',
        details: error.message,
      });
    } else {
      log.error('❌ Unknown Google server auth code error:', error);
      res.status(500).json({ error: 'Google Sign-In failed' });
    }
  }
}

/**
 * Google WEB server-flow authentication (auth code + explicit redirect_uri).
 *
 * The web app's OAuth callback used to do the code exchange AND all the
 * find-or-link-or-create user writes itself with a local Prisma client —
 * which broke when Prisma retired the Accelerate account the web client
 * depended on (P6003 accelerateRetired). The web callback now just forwards
 * the authorization code here.
 *
 * Why a separate endpoint from /auth/google-server-code: that one exchanges
 * with GOOGLE_REDIRECT_URI (empty — native SDK codes). Web authorize requests
 * bind the code to the web callback URL, and Google rejects any exchange that
 * names a different redirect_uri. The caller must therefore send the exact
 * redirect_uri it used, and we whitelist it.
 *
 * Behavior matches the OLD web callback (email lookup, auto-link for password
 * users) so no one loses the ability to sign in; plus the backend-side extras
 * (country fill, ad tracking, Telegram notify, email sync) that the web flow
 * never had. Responds { success, userData: { user, tokens }, isNewUser }.
 */
/**
 * Country for a new web Google account. The web app calls the backend from its
 * own server, so the request IP is the web server's, not the user's: prefer the
 * country code the web app forwards (Cloudflare's geolocation of the user),
 * then the user's forwarded IP, then the request itself. Stored as the full
 * English country name, the same form normal signup uses.
 */
async function webSignupCountry(countryCode: string | undefined, clientIp: string | undefined, req: Request): Promise<string | null> {
  const code = countryCode?.toUpperCase();
  if (code && code !== 'XX' && code !== 'T1') {
    try {
      const name = new Intl.DisplayNames(['en'], { type: 'region' }).of(code);
      if (name && name !== code) return name;
    } catch {
      // fall through to IP detection
    }
  }
  if (clientIp) {
    const fromIp = await detectCountryFromIP(clientIp);
    if (fromIp) return fromIp;
  }
  return getUserCountryFromRequest(req);
}

export async function googleWebAuthCodeAuth(req: Request, res: Response): Promise<void> {
  try {
    const { code, redirectUri, countryCode, clientIp } = req.body as {
      code?: string;
      redirectUri?: string;
      countryCode?: string;
      clientIp?: string;
    };

    if (!code || !redirectUri) {
      res.status(400).json({ error: 'Google authorization code and redirectUri are required' });
      return;
    }

    // Whitelist the redirect_uri — this endpoint exchanges OAuth codes, so a
    // caller-controlled redirect_uri must never broaden which URLs can claim
    // Google codes for our client id.
    const configured = process.env.GOOGLE_WEB_REDIRECT_URI;
    const allowed = configured
      ? redirectUri === configured
      : /^https:\/\/[a-z0-9.-]*learnrithm\.com\/api\/auth\/google\/callback$/.test(redirectUri);
    if (!allowed) {
      log.warn('⛔ Google web auth: rejected redirect_uri', redirectUri);
      res.status(400).json({ error: 'redirectUri is not allowed' });
      return;
    }

    const tokenResponse = await exchangeGoogleCodeForTokens(code, redirectUri);
    const accessToken = tokenResponse.access_token;
    if (!accessToken) {
      res.status(401).json({ error: 'Failed to exchange authorization code for access token' });
      return;
    }

    const googleUser = await getGoogleUserInfo(accessToken);
    const googleEmail = googleUser.email?.toLowerCase();
    const googleName = googleUser.name;
    const googlePicture = googleUser.picture;
    const googleVerified = googleUser.verified_email;

    if (!googleEmail || !googleVerified) {
      res.status(400).json({ error: 'Email not verified or missing' });
      return;
    }

    log.info('🔵 Google web auth: verified user', { email: googleEmail });

    let user = await prisma.user.findUnique({ where: { email: googleEmail } });
    let isNewUser = false;

    if (user) {
      if (isAdminSuspended(user)) {
        res.status(403).json({ ...suspendedBody(), requiresAccountLinking: false });
        return;
      }
      if (user.archived) {
        res.status(403).json({
          error: 'Account disabled. Please contact support@learnrithm.com',
          requiresAccountLinking: false,
          existingEmail: 'support@learnrithm.com'
        });
        return;
      }

      // Auto-link for password/other-provider users — mirrors the old web
      // callback so existing users can keep using "Continue with Google".
      user = await prisma.user.update({
        where: { email: googleEmail },
        data: {
          method: 'google',
          image: googlePicture || user.image,
          isVerified: true,
          lastLogin: new Date().toISOString(),
        }
      });
      log.info('✅ Google web auth: signed in / linked existing user', { userId: user.id });
    } else {
      isNewUser = true;
      const newUser = await prisma.user.create({
        data: {
          email: googleEmail,
          name: googleName,
          image: googlePicture,
          method: 'google',
          isVerified: true,
          privacyPolicy: false,
          password: null,
          plan: 'free',
          lastLogin: new Date().toISOString(),
          // BUG-032: leave country null (schema default) — background IP-geo
          // fill below sets it; never write the 'Unknown' sentinel.
          createdAt: new Date().toISOString(),
        },
      });

      webSignupCountry(countryCode, clientIp, req)
        .then(detectedCountry => {
          if (detectedCountry) {
            prisma.user.update({
              where: { id: newUser.id },
              data: { country: detectedCountry }
            }).catch(err => log.warn('[Google web auth] country update failed:', err.message));
          }
        })
        .catch(err => log.warn('[Google web auth] country detection failed:', err.message));

      user = newUser;
      dispatchRegistrationEvent({
        userId: newUser.id,
        userEmail: newUser.email,
        userIp: req.metadata?.ip,
        userAgent: req.metadata?.userAgent,
      }).catch(err => log.warn('[Google web auth] registration ad tracking failed:', err.message));

      notifyTelegramSignup(newUser.id).catch(() => {});

      setImmediate(async () => {
        if (!user) return;
        try {
          await createOrUpdateContact({
            email: user.email,
            name: user.name,
            country: user.country || undefined,
            signupMethod: 'google',
          });
          await convertKitService.addSubscriberToNewsletter(user.email, user.name);
        } catch (emailError: any) {
          log.warn('⚠️ [Google web auth] email provider sync failed (continuing):', emailError.message);
        }
      });

      log.info('✅ Google web auth: new user created', { userId: user.id, email: user.email });
    }

    const tokens = await generateAuthTokens(user as any);

    res.status(200).json({
      success: 'Google Sign-In successful',
      userData: { user, tokens },
      isNewUser,
    });

    log.info('✅ Google web auth successful for', googleEmail);
  } catch (error) {
    if (error instanceof Error) {
      log.error('❌ Google web auth error:', { message: error.message, name: error.name });
      if (error.message.includes('Failed to exchange Google code')) {
        res.status(401).json({ error: 'Failed to exchange authorization code. Please try again.' });
        return;
      }
      res.status(500).json({ error: 'Google Sign-In failed', details: error.message });
    } else {
      log.error('❌ Unknown Google web auth error:', error);
      res.status(500).json({ error: 'Google Sign-In failed' });
    }
  }
}