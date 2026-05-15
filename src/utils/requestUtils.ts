/**
 * Request Utility Functions
 *
 * Helper functions for extracting user information from requests
 */

import { Request } from 'express';

/**
 * Extract user ID from request (set by frontendSessionAuth middleware)
 *
 * @param req - Express request object
 * @returns User ID or "anonymous" if not found
 */
export function getUserId(req: Request): string {
  const user = req.user as { id?: string } | undefined;
  return user?.id || 'anonymous';
}

/**
 * Extract user info from request (set by frontendSessionAuth middleware)
 *
 * @param req - Express request object
 * @returns User info object with id, email, and name
 */
export function getUserInfo(req: Request): {
  id: string;
  email?: string;
  name?: string;
} {
  const user = req.user as
    | { id?: string; email?: string; name?: string }
    | undefined;
  return {
    id: user?.id || 'anonymous',
    email: user?.email,
    name: user?.name,
  };
}