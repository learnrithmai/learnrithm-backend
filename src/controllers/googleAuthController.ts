// src/controllers/googleAuthController.ts
import { Request, Response } from 'express';
import log from '@/utils/chalkLogger';
import { verifyAndExtractGoogleToken, GoogleUserInfo } from '@/services/googleTokenVerifier';
import prisma from '@/config/db/prisma';
import { generateAuthTokens } from '@/utils/tokenUtils';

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
      // Existing user with this Google account - sign them in
      log.info('✅ Existing user found:', { userId: user.id, email: user.email });

      // Update last login
      user = await prisma.user.update({
        where: { id: user.id },
        data: { lastLogin: new Date().toISOString() },
      });

      // Generate auth tokens
      const tokens = await generateAuthTokens(user);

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
      const tokens = await generateAuthTokens(updatedUser);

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
        isVerified: googleUser.emailVerified,
        country: 'Unknown', // Default country
        lastLogin: new Date().toISOString(),
      },
    });

    log.info('✅ New user created:', { userId: newUser.id, email: newUser.email });

    // Generate auth tokens
    const tokens = await generateAuthTokens(newUser);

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
        imgThumbnail: googleUser.picture || user.imgThumbnail,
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
    if (!user.password && user.method === 'google') {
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
        method: user.password ? 'normal' : user.method,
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