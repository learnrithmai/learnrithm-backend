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
import user from "./user";
import testRouter from "./test";
import notificationRouter from "./notification";
import emailTestRouter from "./email-test";
import analyticsRouter from "./analytics";
import adminRouter from "./admin";
import paymentRouter from "./payment";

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
router.use("/auth", authRouter);
router.use("/payment", paymentRouter); // 🚀 SMOOTH Polar payment webhooks

//* ---------- Protected routes ------------
router.use("/user", user);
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
