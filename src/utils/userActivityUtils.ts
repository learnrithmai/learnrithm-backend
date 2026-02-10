import prisma from "@/config/db/prisma";
import logger from "@/utils/chalkLogger";

/**
 * Updates a user's lastLogin timestamp to current time
 * @param {string} userId The ID of the user who logged in
 * @returns {Promise<boolean>} True if update was successful
 */
export const updateUserLastLogin = async (userId: string): Promise<boolean> => {
  try {
    await prisma.user.update({
      where: { id: userId },
      data: { 
        lastLogin: new Date()
      }
    });
      return true;
  } catch (error: unknown) {
    const err = error as Error;
    logger.error(`Failed to update lastLogin for user ${userId}:`, err?.message || "Unknown error");
    return false;
  }
};

/**
 * Checks if a user is considered inactive based on their lastLogin timestamp
 * @param {Date | null} lastLogin The user's last login timestamp
 * @param {number} thresholdDays The threshold in days to consider a user inactive
 * @returns {boolean} True if the user is inactive
 */
export const isUserInactive = (lastLogin: Date | null, thresholdDays: number = 14): boolean => {
  if (!lastLogin) return true;
  
  const now = new Date();
  const lastLoginDate = new Date(lastLogin);
  const diffInMs = now.getTime() - lastLoginDate.getTime();
  const diffInDays = diffInMs / (1000 * 60 * 60 * 24);
  
  return diffInDays >= thresholdDays;
};
