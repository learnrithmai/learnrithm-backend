import { Router } from "express";
import validate from "express-zod-safe";
import {
  getUser,
  getUserPlanCountry,
  updateUserInfo,
  UpdateUserPassword,
  DeleteUserInfo,
  UpdateUserLanguage,
  GetUserLanguage,
  uploadProfileImage,
  exportUserData,
} from "@controllers/user-controller";
import {
  getMe,
  updateImage,
  getQuizDashboard,
} from "@/controllers/user-data-controller";
import {
  getDailyTasks,
  completeDailyTask,
  spendCoins,
  purchaseStreakFreeze,
  restoreStreak,
} from "@/controllers/daily-task-controller";
import { getQuizResults } from "@/controllers/quizResultsController";
import { asyncWrapper } from "@/middleware/asyncWrapper";
import frontendSessionAuth from "@/middleware/auth/frontendSessionAuth";
import { uploadProfileImage as uploadProfileImageMiddleware } from "@/middleware/multer/multerUploader";
import { deleteAccountRateLimiter } from "@/middleware/rateLimiter/deleteRateLimiter";
import {
  getUserSchema,
  deleteUserSchema,
  updateInfoSchema,
  updateLanguageSchema,
  updatePasswordSchema,
} from "@/validations/userSchema";
import { getUserUsageStats } from "@/utils/usageUtils";
import { getWidgetSummary } from "@/services/user/widgetSummary";

const router = Router({ mergeParams: true });

// â"€â"€â"€ Frontend-session-auth protected routes â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€
// NOTE: /me must come BEFORE /:email to avoid route matching issues
// Lightweight session check for the web app (which no longer reads the
// database itself). frontendSessionAuth already answers 401 "Account is
// disabled" for archived users and 401 "User not found" for unknown ids, so a
// 200 here means the session user exists and is active.
router.get("/account-status", frontendSessionAuth, (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ archived: false, userId: (req.user as any)?.id ?? null });
});
router.get("/me", frontendSessionAuth, asyncWrapper(getMe));
router.post("/image", frontendSessionAuth, asyncWrapper(updateImage));
router.post("/image-upload", frontendSessionAuth, uploadProfileImageMiddleware.single('file'), asyncWrapper(uploadProfileImage));
router.get("/quiz-data", frontendSessionAuth, asyncWrapper(getQuizDashboard));
router.get("/course/:courseId/quiz-results", frontendSessionAuth, asyncWrapper(getQuizResults));
router.get("/usage", frontendSessionAuth, asyncWrapper(async (req: any, res: any) => {
  const user = req.user as { id: string };

  try {
    const usageStats = await getUserUsageStats(user.id);
    res.json(usageStats);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch usage statistics' });
  }
}));

// SECURITY (dd remediation): the four routes below shipped with no auth
// middleware at all — anyone could read any account's plan/country by email,
// rewrite any account's profile by user id, run password-guessing against any
// account, or trigger a full data-export email for any address. They now all
// require an authenticated frontend session, and the controllers self-scope
// to that session user (body id / :email params are ignored or ownership-checked).
// NOTE for callers: web-app callers that posted without an Authorization
// header must send the frontend session token (same contract /update-language
// and /delete-user already use).
// Get user country and plan for real time processing
router.get("/get-country-plan/:email", frontendSessionAuth, validate(getUserSchema), getUserPlanCountry);

// Update user password
router.post(
  "/update-password",
  frontendSessionAuth,
  validate(updatePasswordSchema),
  UpdateUserPassword,
);

// Update user infos
router.post("/update-info", frontendSessionAuth, validate(updateInfoSchema), updateUserInfo);

// Update user language — AUTH + self-scoped: the endpoint previously had no
// auth middleware and trusted the body id, so anyone with a user id could set
// anyone's language. Clients still SEND {id, language} (expo sync) — the id
// is now ignored in favor of the authenticated user.
router.post("/update-language", frontendSessionAuth, validate(updateLanguageSchema), UpdateUserLanguage);

// Read the authenticated user's language preference (web Settings read-back —
// the web prisma path died with Accelerate; pair of /update-language).
router.get("/language", frontendSessionAuth, GetUserLanguage);

// Delete date user infos (with confirmation to prevent accidental deletion)
router.post("/delete-user/:email", frontendSessionAuth, deleteAccountRateLimiter, validate(deleteUserSchema), DeleteUserInfo);

// Export user data — SECURITY (dd remediation): was unauthenticated; anyone
// could trigger the full data-export email for any address. Now
// session-authenticated and self-scoped in the controller.
router.post("/export-data/:email", frontendSessionAuth, validate(getUserSchema), exportUserData);

// â"€â"€â"€ Phase 6: New user endpoints (all require frontendSessionAuth) â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€
import {
  updateLevel,
  getRecentQuizzes,
  getProgress,
  getPowerUps,
  activatePowerUp,
  usePowerUp,
  getContentLimits,
} from "@/controllers/user-data-controller";

router.post("/update-level", frontendSessionAuth, asyncWrapper(updateLevel));
router.get("/recent-quizzes", frontendSessionAuth, asyncWrapper(getRecentQuizzes));
router.get("/progress", frontendSessionAuth, asyncWrapper(getProgress));
// Home-screen widget data (iOS WidgetKit / Android). Must stay above /:email.
router.get("/widget-summary", frontendSessionAuth, asyncWrapper(async (req: any, res: any) => {
  const data = await getWidgetSummary(req.user as { id: string; email: string });
  res.set("Cache-Control", "private, max-age=60");
  res.json({ success: true, data });
}));
router.get("/power-ups", frontendSessionAuth, asyncWrapper(getPowerUps));
router.post("/power-ups", frontendSessionAuth, asyncWrapper(activatePowerUp));
router.put("/power-ups", frontendSessionAuth, asyncWrapper(usePowerUp));
router.post("/content-limits", frontendSessionAuth, asyncWrapper(getContentLimits));

// ─── Daily tasks + coin economy ────────────────────────────────────────────
// GET  /daily-tasks                  → today's task list w/ completion status
// POST /daily-tasks/:taskType/complete → idempotent XP grant for one task
// POST /spend-coins                  → debit coins, append negative XpEvent
router.get("/daily-tasks", frontendSessionAuth, asyncWrapper(getDailyTasks));
router.post(
  "/daily-tasks/:taskType/complete",
  frontendSessionAuth,
  asyncWrapper(completeDailyTask),
);
router.post("/spend-coins", frontendSessionAuth, asyncWrapper(spendCoins));

// ─── Streak economy (freeze + restore) ────────────────────────────────────
// POST /streak-freeze/purchase → buy 1 streak freeze for 100 coins (cap 2)
// POST /streak/restore         → restore last broken streak for 200 coins (48h)
router.post(
  "/streak-freeze/purchase",
  frontendSessionAuth,
  asyncWrapper(purchaseStreakFreeze),
);
router.post("/streak/restore", frontendSessionAuth, asyncWrapper(restoreStreak));

// Bare :email param route — MUST come after every literal GET route (/progress,
// /daily-tasks, /power-ups, /recent-quizzes, /quiz-data, /me, ...) so it doesn't
// shadow them. (Previously registered near the top, which broke those endpoints.)
// Get single user — SELF-SCOPED (dd-hardening follow-up): previously ANY
// caller could read any account's full profile + subscription state and
// enumerate registered emails (404 vs 200). frontendSessionAuth + the
// controller's self-scope check now require the caller's own email. The web
// reads this through the session-auth proxy /api/user/profile-data.
router.get("/:email", frontendSessionAuth, validate(getUserSchema), getUser);

export default router;

/**
 * @swagger
 * tags:
 *   - name: Users
 *     description: Endpoints for user management.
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
 *         name:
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
 *         - name
 *         - country
 *
 *     UpdateUserInfo:
 *       type: object
 *       properties:
 *         id:
 *           type: string
 *         name:
 *           type: string
 *         lastLogin:
 *           type: string
 *           format: date-time
 *         imgThumbnail:
 *           type: string
 *         birthDate:
 *           type: string
 *           format: date-time
 *         phoneNumber:
 *           type: string
 *         institution:
 *           type: string
 *         linkedin:
 *           type: string
 *         instagram:
 *           type: string
 *         facebook:
 *           type: string
 *         x:
 *           type: string
 *       required:
 *         - id
 *
 *     UpdateUserPassword:
 *       type: object
 *       properties:
 *         id:
 *           type: string
 *         password:
 *           type: string
 *           minLength: 8
 *         newPassword:
 *           type: string
 *           minLength: 8
 *       required:
 *         - id
 *         - password
 *         - newPassword
 *
 *     UpdateUserPlan:
 *       type: object
 *       properties:
 *         id:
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
 *       required:
 *         - id
 *         - plan
 *         - ExpirationSubscription
 *
 *     Error:
 *       type: object
 *       properties:
 *         errorMsg:
 *           type: string
 *
 * /users/{email}:
 *   get:
 *     summary: Get a user by email
 *     description: Retrieve user information using the user's email.
 *     tags: [Users]
 *     parameters:
 *       - in: path
 *         name: email
 *         required: true
 *         schema:
 *           type: string
 *           format: email
 *         description: The email of the user to fetch.
 *     responses:
 *       "200":
 *         description: User retrieved successfully.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: string
 *                 user:
 *                   $ref: '#/components/schemas/User'
 *       "404":
 *         description: User not found.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *
 * /users/update-password:
 *   post:
 *     summary: Update user password
 *     description: Update the password of an existing user.
 *     tags: [Users]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/UpdateUserPassword'
 *     responses:
 *       "200":
 *         description: Password updated successfully.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: string
 *       "400":
 *         description: Bad Request - invalid input or password incorrect.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       "404":
 *         description: User not found.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *
 * /users/update-plan:
 *   post:
 *     summary: Update user plan
 *     description: Update the subscription plan and expiration of an existing user.
 *     tags: [Users]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/UpdateUserPlan'
 *     responses:
 *       "200":
 *         description: User plan updated successfully.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: string
 *                 user:
 *                   $ref: '#/components/schemas/User'
 *       "400":
 *         description: Bad Request - missing or invalid fields.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       "404":
 *         description: User not found.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *
 * /users/update-info:
 *   post:
 *     summary: Update user information
 *     description: Update the details of an existing user.
 *     tags: [Users]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/UpdateUserInfo'
 *     responses:
 *       "200":
 *         description: User information updated successfully.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: string
 *                 user:
 *                   $ref: '#/components/schemas/User'
 *       "400":
 *         description: Bad Request - missing or invalid data.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       "404":
 *         description: User not found.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
