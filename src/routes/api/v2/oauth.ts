import { Router } from "express";
import validate from "express-zod-safe";
import log from "@/utils/chalkLogger";

import {
  getGoogleAuthUrl,
  handleGoogleCallback,
  getAppleAuthUrl,
  handleAppleCallback,
  handleAppleWithPrivateEmail,
  linkSocialAccount,
  unlinkSocialAccount,
  appleOAuthHealthCheck,
  googleOAuthHealthCheck,
} from "@controllers/oauth-controller";
import { asyncWrapper } from "@/middleware/asyncWrapper";
import { z } from "zod";

const router = Router({ mergeParams: true });

// ────────────────────────────────────────────────────────────────
// GOOGLE OAUTH ROUTES
// ────────────────────────────────────────────────────────────────

/**
 * @swagger
 * /oauth/google/url:
 *   get:
 *     summary: Get Google OAuth authorization URL
 *     tags: [OAuth]
 *     parameters:
 *       - in: query
 *         name: state
 *         schema:
 *           type: string
 *         description: Optional state parameter for CSRF protection
 *     responses:
 *       200:
 *         description: Returns Google OAuth URL
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 authUrl:
 *                   type: string
 *                   example: "https://accounts.google.com/o/oauth2/v2/auth?client_id=..."
 */
router.get("/google/url", asyncWrapper(getGoogleAuthUrl));

/**
 * @swagger
 * /oauth/google/callback:
 *   get:
 *     summary: Handle Google OAuth callback
 *     tags: [OAuth]
 *     parameters:
 *       - in: query
 *         name: code
 *         required: true
 *         schema:
 *           type: string
 *         description: Authorization code from Google
 *       - in: query
 *         name: state
 *         schema:
 *           type: string
 *         description: State parameter for CSRF protection
 *     responses:
 *       200:
 *         description: Login/signup successful
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: string
 *                 userData:
 *                   type: object
 *                   properties:
 *                     user:
 *                       $ref: '#/components/schemas/User'
 *                     tokens:
 *                       $ref: '#/components/schemas/AuthTokens'
 *       409:
 *         description: Account already exists with this email
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 error:
 *                   type: string
 *                 requiresAccountLinking:
 *                   type: boolean
 *                 existingEmail:
 *                   type: string
 */
router.get("/google/callback", asyncWrapper(handleGoogleCallback));

/**
 * @swagger
 * /oauth/google/health:
 *   get:
 *     summary: Google OAuth configuration health check
 *     tags: [OAuth]
 *     description: Check if Google OAuth is properly configured
 *     responses:
 *       200:
 *         description: Health check results
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 status:
 *                   type: string
 *                   enum: [configured, missing_configuration, misconfigured]
 *                 configuration:
 *                   type: object
 *                 environmentVariables:
 *                   type: object
 */
router.get("/google/health", asyncWrapper(googleOAuthHealthCheck));

// ────────────────────────────────────────────────────────────────
// APPLE OAUTH ROUTES
// ────────────────────────────────────────────────────────────────

/**
 * @swagger
 * /oauth/apple/url:
 *   get:
 *     summary: Get Apple Sign In authorization URL
 *     tags: [OAuth]
 *     parameters:
 *       - in: query
 *         name: state
 *         schema:
 *           type: string
 *         description: Optional state parameter for CSRF protection
 *     responses:
 *       200:
 *         description: Returns Apple OAuth URL
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 authUrl:
 *                   type: string
 *                   example: "https://appleid.apple.com/auth/authorize?client_id=..."
 */
router.get("/apple/url", asyncWrapper(getAppleAuthUrl));

/**
 * @swagger
 * /oauth/apple/health:
 *   get:
 *     summary: Apple OAuth configuration health check
 *     tags: [OAuth]
 *     description: Check if Apple OAuth is properly configured and test client secret generation
 *     responses:
 *       200:
 *         description: Health check results
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 status:
 *                   type: string
 *                   enum: [configured, missing_configuration, misconfigured]
 *                 configuration:
 *                   type: object
 *                 environmentVariables:
 *                   type: object
 *                 clientSecretGeneration:
 *                   type: string
 */
router.get("/apple/health", asyncWrapper(appleOAuthHealthCheck));

/**
 * @swagger
 * /oauth/apple/callback:
 *   post:
 *     summary: Handle Apple Sign In callback
 *     tags: [OAuth]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - code
 *             properties:
 *               code:
 *                 type: string
 *                 description: Authorization code from Apple
 *               state:
 *                 type: string
 *                 description: State parameter for CSRF protection
 *               user:
 *                 type: object
 *                 description: User info from Apple (name only, email is in ID token)
 *               name:
 *                 type: object
 *                 description: Name object from Apple
 *               clientType:
 *                 type: string
 *                 description: Optional client hint (e.g., "ios", "native", "web")
 *     responses:
 *       200:
 *         description: Login/signup successful
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: string
 *                 userData:
 *                   type: object
 *                   properties:
 *                     user:
 *                       $ref: '#/components/schemas/User'
 *                     tokens:
 *                       $ref: '#/components/schemas/AuthTokens'
 *       202:
 *         description: Private email detected, email required
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 needsEmail:
 *                   type: boolean
 *                 appleId:
 *                   type: string
 *                 name:
 *                   type: string
 *                 accessToken:
 *                   type: string
 *                 refreshToken:
 *                   type: string
 *       409:
 *         description: Account already exists with this email
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 error:
 *                   type: string
 *                 requiresAccountLinking:
 *                   type: boolean
 *                 existingEmail:
 *                   type: string
 */
router.post("/apple/callback", asyncWrapper((req: any, res: any, next: any) => {
  log.info('🍎 Apple OAuth callback request received:', {
    method: req.method,
    path: req.path,
    headers: {
      'content-type': req.headers['content-type'],
      'user-agent': req.headers['user-agent'],
      'origin': req.headers['origin'],
      'referer': req.headers['referer']
    },
    bodyKeys: Object.keys(req.body),
    hasCode: !!req.body?.code,
    hasName: !!req.body?.name,
    ip: req.ip,
    timestamp: new Date().toISOString()
  });
  next();
}), asyncWrapper(handleAppleCallback));

/**
 * @swagger
 * /oauth/apple/private-email:
 *   post:
 *     summary: Handle Apple sign in with private email
 *     tags: [OAuth]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - appleId
 *               - email
 *             properties:
 *               appleId:
 *                 type: string
 *               email:
 *                 type: string
 *                 format: email
 *               name:
 *                 type: string
 *               accessToken:
 *                 type: string
 *               refreshToken:
 *                 type: string
 *     responses:
 *       200:
 *         description: Account created successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: string
 *                 userData:
 *                   type: object
 *                   properties:
 *                     user:
 *                       $ref: '#/components/schemas/User'
 *                     tokens:
 *                       $ref: '#/components/schemas/AuthTokens'
 *                 requiresEmailVerification:
 *                   type: boolean
 */
router.post("/apple/private-email", asyncWrapper(handleAppleWithPrivateEmail));

// ────────────────────────────────────────────────────────────────
// ACCOUNT LINKING ROUTES
// ────────────────────────────────────────────────────────────────

const linkSocialAccountSchema = {
  body: z.object({
    userId: z.string(),
    provider: z.enum(['google', 'apple']),
    socialId: z.string(),
    accessToken: z.string(),
    idToken: z.string().optional(),
  }),
};

/**
 * @swagger
 * /oauth/link:
 *   post:
 *     summary: Link social account to existing email account
 *     tags: [OAuth]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - userId
 *               - provider
 *               - socialId
 *               - accessToken
 *             properties:
 *               userId:
 *                 type: string
 *               provider:
 *                 type: string
 *                 enum: [google, apple]
 *               socialId:
 *                 type: string
 *                 description: Google user ID or Apple subject identifier
 *               accessToken:
 *                 type: string
 *               idToken:
 *                 type: string
 *     responses:
 *       200:
 *         description: Account linked successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 message:
 *                   type: string
 *                 user:
 *                   $ref: '#/components/schemas/User'
 */
router.post("/link", validate(linkSocialAccountSchema), asyncWrapper(linkSocialAccount));

const unlinkSocialAccountSchema = {
  body: z.object({
    userId: z.string(),
    provider: z.enum(['google', 'apple']),
  }),
};

/**
 * @swagger
 * /oauth/unlink:
 *   post:
 *     summary: Unlink social account from user account
 *     tags: [OAuth]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - userId
 *               - provider
 *             properties:
 *               userId:
 *                 type: string
 *               provider:
 *                 type: string
 *                 enum: [google, apple]
 *     responses:
 *       200:
 *         description: Account unlinked successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 message:
 *                   type: string
 *                 user:
 *                   $ref: '#/components/schemas/User'
 */
router.post("/unlink", validate(unlinkSocialAccountSchema), asyncWrapper(unlinkSocialAccount));

export default router;
