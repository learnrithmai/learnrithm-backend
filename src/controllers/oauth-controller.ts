import prisma from "@/config/db/prisma";
import { getCookieOptions } from "@/config/security/cookieOptions";
import { asyncWrapper } from "@/middleware/asyncWrapper";
import log from "@/utils/chalkLogger";
import { Prisma, AuthType } from "@prisma/client";
import {
  generateAccessToken,
  generateAuthTokens,
  generateVerifyEmailToken,
  generateAppleClientSecret,
} from "@/utils/tokenUtils";
import { toUserInterface } from "@/utils/userUtils";
import {
  sendVerificationEmail as sendVerificationEmailUtil,
} from "@/utils/emailUtils";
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
  async (req: Request, res: Response): Promise<void> => {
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
  async (req: Request, res: Response): Promise<void> => {
  try {
    const { code, state } = req.query;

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
    let user = await prisma.user.findUnique({
      where: { email },
    });

    if (user) {
      // User exists - check if they have Google auth
      const existingGoogleAuth = user.googleAuth;

      if (existingGoogleAuth) {
        // User already has Google linked - log them in
        const authData = await generateAuthTokens(user.id);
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
          googleAuth: {
            create: {
              googleId: googleUser.id,
              accessToken: access_token,
              idToken: id_token,
              refreshToken: tokenResponse.data.refresh_token,
            },
          },
        },
      });

      // Send welcome email
      await createOrUpdateContact(newUser);
      await sendVerificationEmailUtil(newUser);
      await convertKitService(newUser);

      const authData = await generateAuthTokens(newUser.id);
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

export const appleOAuthConfig = {
  clientId: process.env.APPLE_CLIENT_ID || "",
  redirectUri: process.env.APPLE_REDIRECT_URI || "https://app.learnrithm.com/api/auth/apple/callback",
  teamId: process.env.APPLE_TEAM_ID || "",
  keyId: process.env.APPLE_KEY_ID || "",
};

/**
 * Get Apple Sign In URL for frontend
 */
export const getAppleAuthUrl = asyncWrapper(
  async (req: Request, res: Response): Promise<void> => {
  try {
    const { state } = req.query;
    const scopes = ['name', 'email'];

    const authUrl = `https://appleid.apple.com/auth/authorize?client_id=${appleOAuthConfig.clientId}&redirect_uri=${encodeURIComponent(appleOAuthConfig.redirectUri)}&response_type=code&response_mode=query&scope=${encodeURIComponent(scopes.join(' '))}&state=${state || 'apple_auth'}`;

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
  async (req: Request, res: Response): Promise<void> => {
  try {
    const { code, state, user: appleUser, name: appleName } = req.body;

    if (!code) {
      return res.status(400).json({ error: 'Authorization code is required' });
    }

    // Exchange code for tokens
    const tokenResponse = await axios.post('https://appleid.apple.com/auth/token', {
      code: code,
      client_id: appleOAuthConfig.clientId,
      client_secret: generateAppleClientSecret(),
      redirect_uri: appleOAuthConfig.redirectUri,
      grant_type: 'authorization_code',
    });

    const { access_token, id_token, refresh_token } = tokenResponse.data;

    // Decode the ID token to get user info
    const decodedToken = parseJWT(id_token);

    // Handle Apple email privacy
    let email = decodedToken.email?.toLowerCase();
    const isEmailPrivate = !email || email.includes('@privaterelay.appleid.com');

    if (isEmailPrivate) {
      // For private emails, we'll need to ask for email later
      // Store the Apple user info and return a response indicating email needed
      log.info(`Apple sign in with private email, user: ${decodedToken.sub}`);
      return res.status(202).json({
        needsEmail: true,
        appleId: decodedToken.sub,
        name: appleName || decodedToken.name,
        accessToken: access_token,
        refreshToken: refresh_token,
      });
    }

    // Check if user exists
    let user = await prisma.user.findUnique({
      where: { email },
    });

    if (user) {
      // User exists - check if they have Apple auth
      const existingAppleAuth = user.appleAuth;

      if (existingAppleAuth) {
        // User already has Apple linked - log them in
        const authData = await generateAuthTokens(user.id);
        const userInterface = toUserInterface(user);

        log.info(`Apple login for existing user: ${email}`);
        return res.json({
          success: "Login successful: " + userInterface.name + "!",
          userData: {
            user: userInterface,
            tokens: authData,
          },
        });
      } else {
        // User exists but no Apple auth - offer to link
        log.info(`User exists without Apple auth: ${email}`);
        return res.status(409).json({
          error: 'Account with this email already exists. Please link your Apple account in settings.',
          requiresAccountLinking: true,
          existingEmail: email,
        });
      }
    } else {
      // New user - create account
      const generatedPassword = Math.random().toString(36).slice(-12) + "Aa1!";
      const userName = appleName || decodedToken.name || "Apple User";

      const newUser = await prisma.user.create({
        data: {
          name: userName,
          email: email,
          password: await bcrypt.hash(generatedPassword, 10),
          image: null, // Apple doesn't provide profile picture by default
          method: 'apple',
          isVerified: true, // Apple emails are verified
          appleAuth: {
            create: {
              appleId: decodedToken.sub,
              accessToken: access_token,
              idToken: id_token,
              refreshToken: refresh_token,
              isEmailPrivate: isEmailPrivate,
            },
          },
        },
      });

      // Send welcome email
      await createOrUpdateContact(newUser);
      await sendVerificationEmailUtil(newUser);
      await convertKitService(newUser);

      const authData = await generateAuthTokens(newUser.id);
      const userInterface = toUserInterface(newUser);

      log.info(`New user created via Apple: ${email}`);
      res.json({
        success: "User " + userInterface.email + " created and logged in successfully!",
        userData: {
          user: userInterface,
          tokens: authData,
        },
      });
    }
  } catch (error: any) {
    log.error('Apple OAuth error:', error);
    res.status(500).json({ error: 'Apple authentication failed' });
  }
});

/**
 * Handle Apple sign in with private email
 */
export const handleAppleWithPrivateEmail = asyncWrapper(
  async (req: Request, res: Response): Promise<void> => {
  try {
    const { appleId, email, name, accessToken, refreshToken } = req.body;

    if (!appleId || !email) {
      return res.status(400).json({ error: 'Apple ID and email are required' });
    }

    // Check if user already exists with this Apple ID
    const existingUserByAppleId = await prisma.user.findFirst({
      where: {
        appleAuth: {
          appleId: appleId,
        },
      },
    });

    if (existingUserByAppleId) {
      // User already signed up - log them in
      const authData = await generateAuthTokens(existingUserByAppleId.id);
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

    const newUser = await prisma.user.create({
      data: {
        name: name || "Apple User",
        email: email.toLowerCase(),
        password: await bcrypt.hash(generatedPassword, 10),
        image: null,
        method: 'apple',
        isVerified: false, // Private email needs verification
        appleAuth: {
          create: {
            appleId: appleId,
            accessToken: accessToken,
            idToken: '',
            refreshToken: refreshToken,
            isEmailPrivate: true,
          },
        },
      },
    });

    // Send welcome email
    await createOrUpdateContact(newUser);
    await sendVerificationEmailUtil(newUser);
    await convertKitService(newUser);

    const authData = await generateAuthTokens(newUser.id);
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
  async (req: Request, res: Response): Promise<void> => {
  try {
    const { userId, provider, socialId, accessToken, idToken } = req.body;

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
          googleAuth: {
            create: {
              googleId: socialId,
              accessToken: accessToken,
              idToken: idToken || '',
              refreshToken: '',
            },
          },
        },
      });
    } else if (provider === 'apple') {
      await prisma.user.update({
        where: { id: userId },
        data: {
          appleAuth: {
            create: {
              appleId: socialId,
              accessToken: accessToken,
              idToken: idToken || '',
              refreshToken: '',
              isEmailPrivate: false,
            },
          },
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
  async (req: Request, res: Response): Promise<void> => {
  try {
    const { userId, provider } = req.body;

    const user = await prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    let updateData: any = {};

    if (provider === 'google') {
      updateData.googleAuth = { delete: true };
    } else if (provider === 'apple') {
      updateData.appleAuth = { delete: true };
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