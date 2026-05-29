/**
 * Deleted Account Check Middleware
 *
 * This middleware ensures that soft-deleted accounts cannot be accessed or recovered,
 * maintaining the illusion of permanent deletion while retaining data for legal purposes.
 *
 * User Experience: "Account not found" if they try to log in
 * Backend Reality: Account exists but is marked as deleted and inaccessible
 */

import { Request, Response, NextFunction } from 'express';
import prisma from '@/config/db/prisma';

/**
 * Middleware to check if a user account has been soft-deleted
 * Returns "account not found" to maintain the illusion of permanent deletion
 */
export async function checkDeletedAccount(req: Request, res: Response, next: NextFunction) {
  try {
    const { email } = req.body;

    if (!email) {
      return next();
    }

    // Check if user exists and is deleted
    const user = await prisma.user.findUnique({
      where: { email },
      select: {
        id: true,
        email: true,
        archived: true,
        method: true,
      }
    });

    // If user exists but is marked as deleted, return "not found" error
    // This maintains the illusion that the account is permanently deleted
    if (user && user.archived) {
      console.log('[Auth] Attempted login with deleted account:', {
        attemptedEmail: email,
        deletionStatus: 'archived',
        userExperience: 'Account appears permanently deleted',
        securityAction: 'Preventing access to deleted account'
      });

      return res.status(401).json({
        errorMsg: "Invalid email or password",
        status: 401,
        // Security: Don't reveal that the account was deleted
        // User gets same error as if account never existed
      });
    }

    // If user doesn't exist or isn't deleted, continue normally
    next();
  } catch (error) {
    // If check fails, continue to avoid blocking legitimate logins
    console.error('[Deleted Account Check] Error:', error);
    next();
  }
}

/**
 * Check if an email belongs to a deleted account
 * Returns true if the account is deleted, false otherwise
 */
export async function isAccountDeleted(email: string): Promise<boolean> {
  try {
    const user = await prisma.user.findUnique({
      where: { email },
      select: {
        archived: true,
        method: true,
      }
    });

    return user && user.archived;
  } catch (error) {
    console.error('[Deleted Account Check] Error:', error);
    return false;
  }
}

/**
 * Get deletion information for a soft-deleted account
 * For legal/admin purposes only - not exposed to users
 */
export async function getDeletionInfo(email: string): Promise<{
  isDeleted: boolean;
  deletionDate?: Date;
  deletionReason?: string;
  legalRetentionUntil?: Date;
}> {
  try {
    const user = await prisma.user.findUnique({
      where: { email },
      select: {
        archived: true,
        archivedAt: true,
        archivedReason: true,
        previousData: true,
      }
    });

    if (!user || !user.archived) {
      return { isDeleted: false };
    }

    const deletionRecord = user.previousData as any;

    return {
      isDeleted: true,
      deletionDate: user.archivedAt,
      deletionReason: user.archivedReason,
      legalRetentionUntil: deletionRecord?.dataRetainedUntil
        ? new Date(deletionRecord.dataRetainedUntil)
        : undefined,
    };
  } catch (error) {
    console.error('[Deletion Info] Error:', error);
    return { isDeleted: false };
  }
}