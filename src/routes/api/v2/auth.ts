import { Router } from "express";
import validate from "express-zod-safe";

import {
  registerUser,
  login,
  logout,
  refreshTokens,
  forgotPassword,
  resetPassword,
  sendVerificationEmail,
  verifyEmail,
} from "@controllers/auth-controller";
import {
  validateSignupEmail,
  validateReferralGet,
  validateReferralPost,
  checkAuthMethod,
} from "@/controllers/auth-support-controller";
import { asyncWrapper } from "@/middleware/asyncWrapper";
import {
  registerUserSchema,
  loginSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
  verifyEmailSchema,
} from "@/validations/authSchema";

const router = Router({ mergeParams: true });


// Apply validation with the custom error handler
router.post("/register", validate(registerUserSchema), registerUser);

//test
router.get("/test", async (req, res) => {
  const ip =
    req.headers["x-forwarded-for"]?.toString().split(",")[0] ||
    req.socket.remoteAddress;

  // Optional: Use fetch to call a GeoIP API
  const geoRes = await fetch(`https://ipapi.co/${ip}/json/`);
  const geoData = await geoRes.json();

  console.log("User country:", geoData.country_name);
  res.send("test");
});

// User login
router.post("/login", validate(loginSchema), login);

// User logout
router.post("/logout", logout);

// Refresh auth tokens
router.post("/refresh-tokens", refreshTokens);

// Forgot password: send reset instructions
router.post("/forgot-password", validate(forgotPasswordSchema), forgotPassword);

// Reset password with provided token
router.post("/reset-password", validate(resetPasswordSchema), resetPassword);

// Send a verification email
router.post("/send-verification-email", sendVerificationEmail);

// Verify email using the token from query parameters
router.post("/verify-email", validate(verifyEmailSchema), verifyEmail);

// â”€â”€â”€ Pre-auth validation (public) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
router.post("/validate-signup-email", asyncWrapper(validateSignupEmail));
router.get("/validate-referral", asyncWrapper(validateReferralGet));
router.post("/validate-referral", asyncWrapper(validateReferralPost));
router.post("/check-auth-method", asyncWrapper(checkAuthMethod));

export default router;

/**
 * @swagger
 * tags:
 *   - name: Auth
 *     description: Authentication endpoints for user registration, login, logout, token refresh, password reset and email verification.
 *
 * components:
 *   securitySchemes:
 *     bearerAuth:
 *       type: http
 *       scheme: bearer
 *       bearerFormat: JWT
 *
 *   schemas:
 *     User:
 *       type: object
 *       properties:
 *         id:
 *           type: string
 *         email:
 *           type: string
 *           format: email
 *         isVerified:
 *           type: boolean
 *         Name:
 *           type: string
 *         birthDate:
 *           type: string
 *           format: date-time
 *         country:
 *           type: string
 *         lastLogin:
 *           type: string
 *           format: date-time
 *         institution:
 *           type: string
 *         phoneNumber:
 *           type: string
 *         linkedin:
 *           type: string
 *         instagram:
 *           type: string
 *         facebook:
 *           type: string
 *         x:
 *           type: string
 *         imgThumbnail:
 *           type: string
 *         plan:
 *           type: string
 *           enum:
 *             - trial_monthly
 *             - trial_yearly
 *             - charged_monthly
 *             - charged_yearly
 *         ExpirationSubscription:
 *           type: string
 *           format: date-time
 *         createdAt:
 *           type: string
 *           format: date-time
 *       required:
 *         - id
 *         - email
 *         - isVerified
 *         - Name
 *         - country
 *
 *     AuthTokens:
 *       type: object
 *       properties:
 *         access:
 *           type: object
 *           properties:
 *             token:
 *               type: string
 *             expires:
 *               type: string
 *               format: date-time
 *         refresh:
 *           type: object
 *           properties:
 *             token:
 *               type: string
 *             expires:
 *               type: string
 *               format: date-time
 *       required:
 *         - access
 *         - refresh
 *
 *     Error:
 *       type: object