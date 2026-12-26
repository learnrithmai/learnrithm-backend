import { isDev } from "@/config/const";
import { swaggerOptions } from "@/config/swagger-docs/swaggerConfig";
import { Router } from "express";
import swaggerJsdoc from "swagger-jsdoc";
import swaggerUi from "swagger-ui-express";
import authRouter from "./auth";
import oauthRouter from "./oauth";
import mcpApiRouter from "./mcp";
import healthRouter from "./health";
import user from "./user";
import notificationRouter from "./notification";
import expoNotificationsRouter from "./expoNotifications";
import liveActivityRouter from "./liveActivity";
import notificationsAdminRouter from "./notificationsAdmin";
import masteryDebugRouter from "./masteryDebug";
import agentPathDebugRouter from "./agentPathDebug";
import onboardingContextRouter from "./onboardingContext";
import appRedirectRouter from "./appRedirect";
import analyticsRouter from "./analytics";
import adminRouter from "./admin";
import communityAdminRouter from "./admin/community";
import paymentRouter from "./payment";
import creditsRouter from "./credits";
import streakRouter from "./streak";
import emailWebhookRouter from "./emailWebhook";
import emailUnsubscribeRouter from "./emailUnsubscribe";
import aiRouter from "./ai";
import chatRouter from "./chat";
import avatarRouter from "./avatar";
import teacherRouter from "./teacher";
import uploadRouter from "./upload";
import quizRouter from "./quiz";
import examsRouter from "./exams";
import courseRouter from "./course";
import subscriptionsRouter from "./subscriptions";
import frontendSessionAuth from "@/middleware/auth/frontendSessionAuth";
import { aiRateLimiter } from "@/middleware/rateLimiter/aiRateLimiter";
import { adsIntentRateLimiter } from "@/middleware/rateLimiter/adsIntentRateLimiter";
import assignmentRouter from "./assignments";
import progressRouter from "./progress";
import onesignalRouter from "./onesignal";
import quizFlowRouter from "./quizFlow";
import studyRouter from "./study";
import topicRouter from "./topic";
import leaderboardRouter from "./leaderboard";
import shopRouter from "./shop";
import leagueRouter from "./league";
import adsRouter from "./ads";
import onboardingChatRouter from "./onboardingChat";
import internalCronRouter from "./internalCron";
import monitorApiRouter from "./monitorApi";
import { kitoReplyRateLimiter } from "@/middleware/rateLimiter/kitoReplyRateLimiter";

const router = Router();

const specs = swaggerJsdoc(swaggerOptions);

if (isDev) {
  router.use(
    "/docs",
    swaggerUi.serve,
    swaggerUi.setup(specs, {
      explorer: true,
    }),);
}

//*  --------- Public routes ---------------
router.use(appRedirectRouter); // smart redirect page for email deep links (/o/a/:id)
router.use("/health", healthRouter);
router.use("/internal/monitor", monitorApiRouter); // incidents API + test hooks (x-monitor-key); unmatched paths fall through
router.use("/internal", internalCronRouter); // Worker scheduled() → streak sweep / engine tick (secret-guarded)
router.use("/auth", authRouter);
router.use("/oauth", oauthRouter);
router.use("/mcp", mcpApiRouter); // MCP connector: consent + Connected AI (session auth per route)
router.use("/payment", paymentRouter); // ðŸš€ SMOOTH Polar payment webhooks
router.use("/credits", frontendSessionAuth, creditsRouter); // credit packs (Paystack one-offs) — web proxies here (Accelerate retirement)
router.use("/exams", examsRouter); // exam bank catalog (public — powers pre-signup exam picker)
router.use("/webhooks", emailWebhookRouter); // email-provider webhooks (auth via producer-signature HMAC)
router.use("/email", emailUnsubscribeRouter); // one-click unsubscribe (auth via HMAC token in URL — PUBLIC by design)

//* ---------- Protected routes ------------
router.use("/user", user);
router.use("/leaderboard", leaderboardRouter);
router.use("/shop", shopRouter);
router.use("/league", leagueRouter);
router.use("/streak", streakRouter);
router.use("/progress", progressRouter);
router.use("/onesignal", frontendSessionAuth, onesignalRouter);
router.use("/notifications", frontendSessionAuth, liveActivityRouter);
router.use("/notifications", frontendSessionAuth, expoNotificationsRouter);
router.use("/notifications/admin", frontendSessionAuth, notificationsAdminRouter);
router.use("/mastery-debug", masteryDebugRouter);
router.use("/ai", frontendSessionAuth, aiRateLimiter, aiRouter);
router.use("/chat", frontendSessionAuth, aiRateLimiter, chatRouter);
// PUBLIC on purpose: the app shows the Hola banner on onboarding and signup,
// before there is an account, and those calls were all rejected with 401
// while this sat behind frontendSessionAuth. Its own per-IP bucket replaces
// aiRateLimiter, which needs a user (and spent the learner's AI quota on ads).
router.use("/ads", adsIntentRateLimiter, adsRouter);
// PUBLIC on purpose: onboarding runs before sign-up. Own per-IP bucket.
router.use("/onboarding-chat", kitoReplyRateLimiter, onboardingChatRouter);
router.use("/avatar", frontendSessionAuth, avatarRouter);
router.use("/teacher", frontendSessionAuth, teacherRouter); // AI Teacher: voice + checked teaching board
router.use("/agent-path", frontendSessionAuth, agentPathDebugRouter); // Jerry's Path admin/debug driver
router.use("/onboarding-context", frontendSessionAuth, onboardingContextRouter); // Jerry's Path cold-start input (declared onboarding context)
router.use("/upload", frontendSessionAuth, uploadRouter);
router.use("/quiz", quizRouter);
router.use("/quiz-flow", frontendSessionAuth, quizFlowRouter);
router.use("/study", frontendSessionAuth, studyRouter); // guided study sessions + exam mode
router.use("/course", courseRouter);
router.use(topicRouter);
router.use("/assignments", frontendSessionAuth, assignmentRouter);
router.use("/subscriptions", subscriptionsRouter);
router.use("/admin/notifications", notificationRouter);
router.use("/admin", adminRouter);
router.use("/admin", communityAdminRouter); // community partner codes + redemptions
router.use("/analytics", analyticsRouter);

export default router;