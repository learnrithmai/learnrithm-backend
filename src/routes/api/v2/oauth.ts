import { Router } from "express";
import validate from "express-zod-safe";
import log from "@/utils/chalkLogger";

import {
  getAppleAuthUrl,
  handleAppleCallback,
  handleAppleWithPrivateEmail,
  linkSocialAccount,
  unlinkSocialAccount,
  appleOAuthHealthCheck,
} from "@controllers/oauth-controller";
import { asyncWrapper } from "@/middleware/asyncWrapper";
import frontendSessionAuth from "@/middleware/auth/frontendSessionAuth";
import { z } from "zod";

const router = Router({ mergeParams: true });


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
 *               - identityToken
 *               - user
 *             properties:
 *               identityToken:
 *                 type: string
 *                 description: Identity token (JWT) from Apple
 *               user:
 *                 type: string
 *                 description: Apple user identifier (sub from JWT)
 *               name:
 *                 type: string
 *                 description: User's full name (only on first sign-in; display hint)
 *               email:
 *                 type: string
 *                 description: >
 *                   Client-supplied email. DISPLAY HINT ONLY — ignored for
 *                   identity matching, linking, and account creation. Identity
 *                   always comes from the verified identity token's email.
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
router.post("/apple/callback", asyncWrapper(async (req: any, res: any, next: any) => {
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
    hasIdentityToken: !!req.body?.identityToken,
    hasUser: !!req.body?.user,
    hasName: !!req.body?.name,
    hasEmail: !!req.body?.email,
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
 *     security:
 *       - bearerAuth: []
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
// SECURITY: these mutate auth methods and were previously unauthenticated
// (any caller could flip any userId's auth method). Both now require a
// verified session, and the controllers verify the session user owns the
// target account.
router.post(
  "/link",
  frontendSessionAuth,
  validate(linkSocialAccountSchema),
  asyncWrapper(linkSocialAccount),
);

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
 *     security:
 *       - bearerAuth: []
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
router.post(
  "/unlink",
  frontendSessionAuth,
  validate(unlinkSocialAccountSchema),
  asyncWrapper(unlinkSocialAccount),
);

export default router;
