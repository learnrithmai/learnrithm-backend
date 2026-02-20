import dotenv from "dotenv";

// Load environment variables FIRST, before any other imports
dotenv.config();

import express, { Application, Request, Response } from "express";
import passport from "passport";
import { swaggerOptions } from "./config/swagger-docs/swaggerConfig";
import swaggerUi from "swagger-ui-express";
import swaggerJSDoc from "swagger-jsdoc";
import helmet from "helmet";
import cors from "cors";
import morgan from "morgan";
import { credentials } from "./middleware/auth/credentials";
import { helmetOptions } from "./config/security/helmetOptions";
import { corsOptions } from "./config/security/corsOptions";
import { enhancedOriginEnforcement } from "./config/security/originFiltering";
import { rateLimiterMiddleware } from "./middleware/rateLimiter/rateLimiter";
import cookieParser from "cookie-parser";
import compression from "compression";
import { attachMetadata } from "./middleware/attachMetadata";
import { jwtStrategy } from "./config/auth/passportjsConfig";
import prisma from "./config/db/prisma";
import { ENV } from "./validations/envSchema";
import logger from "./utils/chalkLogger";
import apiV2Routes from "@routes/api/v2";
import paymentRoutes from "@routes/api/v2/payment";
import paystackRoutes from "@routes/api/v2/paystack";
import { errorHandler } from "./middleware/errorHandler";
import {
  morganErrorHandler,
  morganSuccessHandler,
} from "./config/logging/morganConfig";
import { initInactiveUserEmailScheduler } from "./services/scheduler/inactiveUserEmailService";
import { initSubscriptionFollowUpScheduler } from "./services/scheduler/subscriptionFollowUpService";
import { startReconciliationJob } from "./jobs/reconcile";
import { initParentSubscriptionReminderScheduler } from "./services/scheduler/parentSubscriptionReminderService";
import { initAnalyticsSystem } from "./services/analytics";
import { initPartnerServices } from "./services/partner";

const app: Application = express();

// Trust Proxy for Proxies (Heroku, Render.com, Docker behind Nginx, etc)
app.set("trust proxy", true);

// Set security HTTP headers
app.use(helmet(helmetOptions));

// Generate Swagger specification from your config
const swaggerSpec = swaggerJSDoc(swaggerOptions);

// Mount Swagger UI at /api-docs
app.use("/api-docs", swaggerUi.serve, swaggerUi.setup(swaggerSpec));

//? Morgan console logger
app.use(morgan("dev"));
app.use(morganSuccessHandler);
app.use(morganErrorHandler);

// Handle options credentials check - before CORS!
app.use(credentials);

// Cross Origin Resource Sharing
app.use(cors(corsOptions));

// Enhanced Origin Enforcement Middleware with Bot Detection
app.use(enhancedOriginEnforcement);

// Global RateLimiter to protect against DDoS and brute force attacks.
app.use(rateLimiterMiddleware);

// Parse urlencoded and json request bodies
app.use(express.urlencoded({ limit: "1mb", extended: true }));
app.use(express.json({ limit: "1mb" }));

// Middleware for cookies
app.use(cookieParser());

// Attach metadata (req time, IP, user agent) to request object
app.use(attachMetadata);

// Compress response bodies
app.use(compression());

// Disable "x-powered-by Express" in the request header