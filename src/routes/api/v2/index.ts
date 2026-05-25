import { isDev } from "@/config/const";
import { swaggerOptions } from "@/config/swagger-docs/swaggerConfig";
import { multerErrorHandler } from "@/middleware/multer/multerErrorHandler";
import {
  uploadPDF,
  uploadPDFOptions,
} from "@/middleware/multer/multerUploader";
import { Router } from "express";
import swaggerJsdoc from "swagger-jsdoc";
import swaggerUi from "swagger-ui-express";
import authRouter from "./auth";
import oauthRouter from "./oauth";
import healthRouter from "./health";
import user from "./user";
import testRouter from "./test";
import notificationRouter from "./notification";
import emailTestRouter from "./email-test";
import analyticsRouter from "./analytics";
import adminRouter from "./admin";
import paymentRouter from "./payment";
import streakRouter from "./streak";
import aiRouter from "./ai";
import chatRouter from "./chat";
import uploadRouter from "./upload";
import quizRouter from "./quiz";
import courseRouter from "./course";
import cronRouter from "./cron";
import subscriptionsRouter from "./subscriptions";
import frontendSessionAuth from "@/middleware/auth/frontendSessionAuth";
import { aiRateLimiter } from "@/middleware/rateLimiter/aiRateLimiter";
import assignmentRouter from "./assignments";
import progressRouter from "./progress";
import onesignalRouter from "./onesignal";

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
router.use("/health", healthRouter);
router.use("/auth", authRouter);
router.use("/oauth", oauthRouter);
router.use("/payment", paymentRouter); // ðŸš€ SMOOTH Polar payment webhooks

//* ---------- Protected routes ------------
router.use("/user", user);
router.use("/streak", streakRouter);
router.use("/progress", progressRouter);
router.use("/onesignal", frontendSessionAuth, onesignalRouter);
router.use("/ai", frontendSessionAuth, aiRateLimiter, aiRouter);
router.use("/chat", frontendSessionAuth, aiRateLimiter, chatRouter);
router.use("/upload", frontendSessionAuth, uploadRouter);
router.use("/quiz", quizRouter);
router.use("/course", courseRouter);
router.use("/assignments", frontendSessionAuth, assignmentRouter);
router.use("/cron", cronRouter);
router.use("/subscriptions", subscriptionsRouter);
router.use("/admin/notifications", notificationRouter);
router.use("/admin", adminRouter);
router.use("/analytics", analyticsRouter);

// Test routes (only accessible in development)
if (isDev) {
  router.use("/test", testRouter);
  router.use("/email-test", emailTestRouter);
}

router
  .route("/upload")
  .post(uploadPDF.single("files"), multerErrorHandler(uploadPDFOptions));

export default router;