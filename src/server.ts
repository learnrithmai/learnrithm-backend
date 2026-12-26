import dotenv from "dotenv";

// Load environment variables FIRST, before any other imports
dotenv.config();

// ADD SENTRY INITIALIZATION - MUST BE SECOND
import { initializeSentry } from "./config/sentry";
import * as Sentry from "@sentry/node";
initializeSentry();
import { initRespan } from "./config/respan";

import express, { Application, Request, Response } from "express";
import passport from "passport";
import { swaggerOptions } from "./config/swagger-docs/swaggerConfig";
import swaggerUi from "swagger-ui-express";
import swaggerJsDoc from "swagger-jsdoc";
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
import { requestDedupMiddleware } from "./middleware/rateLimiter/requestDedup";
import { jwtStrategy } from "./config/auth/passportjsConfig";
import prisma from "./config/db/prisma";
import { ENV } from "./validations/envSchema";
import logger from "./utils/chalkLogger";
import apiV2Routes from "@routes/api/v2";
import paymentRoutes from "@routes/api/v2/payment";
import paystackRoutes from "@routes/api/v2/paystack";
import revenuecatRoutes from "./routes/webhooks/revenuecat";
import telegramWebhookRoutes from "./routes/webhooks/telegram";
import { createMcpProtocolRouter } from "./routes/mcp";
import { createDeveloperRouter } from "./routes/developers";
import { errorHandler } from "./middleware/errorHandler";
import {
  sentryUserContextMiddleware,
  trackAuthEvents,
  sentryRequestContext,
  sentryPerformanceTracker,
  sentryErrorTracker,
} from "./middleware/auth/sentryUserContext";
import {
  morganErrorHandler,
  morganSuccessHandler,
} from "./config/logging/morganConfig";
import { initInactiveUserEmailScheduler } from "./services/scheduler/inactiveUserEmailService";
import { ensureXpCollections } from "./services/xp/xpStore";
import { initSubscriptionFollowUpScheduler } from "./services/scheduler/subscriptionFollowUpService";
import { startReconciliationJob } from "./jobs/reconcile";
import { initExpirySweepScheduler } from "./jobs/expirySweep";
import { polarRawBodyCapture } from "./middleware/webhookSecurity";
import { initParentSubscriptionReminderScheduler } from "./services/scheduler/parentSubscriptionReminderService";
import { initAnalyticsSystem } from "./services/analytics";
import { initTelegramDigestScheduler } from "./services/telegramDigestService";
import { initPartnerServices } from "./services/partner";
import { initAssignmentReminderScheduler } from "./services/scheduler/assignmentReminderService";
import { initStreakReminderScheduler } from "./services/scheduler/streakReminderService";
import { initDailyAssignmentScheduler } from "./services/scheduler/dailyAssignmentScheduler";
import { initAssignmentReminderJerryScheduler } from "./services/scheduler/assignmentReminderJerry";
import { initAgentPathScheduler } from "./services/agentPath/scheduler";
import { initNotificationEngineScheduler } from "./services/notifications/scheduler";
import { initStudyPushScheduler } from "./services/notifications/studyPushes";
import { initXpEconomy } from "./services/xp/xpPushes";
import { initializeSchedulers } from "./utils/schedulerUtils";
import { setupJobHealthMonitoring } from "./utils/schedulerMonitoring";
import { installMonitoring } from "./services/monitoring";
import { responseWatcher } from "./services/monitoring/errorWatch";
import clientErrorsRouter from "./routes/api/v2/clientErrors";

const app: Application = express();

// Trust Proxy for Proxies (Heroku, Render.com, Docker behind Nginx, etc)
app.set("trust proxy", true);

// Set security HTTP headers
app.use(helmet(helmetOptions));

// Production alerting: observes every response (5xx, webhook rejections, slow
// routes) and reports to Telegram. Never blocks or throws.
app.use(responseWatcher);

// ADD SENTRY REQUEST CONTEXT - MUST BE EARLY IN PIPELINE
app.use(sentryRequestContext);
app.use(sentryPerformanceTracker);

// Generate Swagger specification from your config
const swaggerSpec = swaggerJsDoc(swaggerOptions);

// Mount Swagger UI at /api-docs
// API docs are a development-only recon surface — an attacker reading the
// full interactive API documentation on production is a gift (live 2026-11-08
// audit: mounted unconditionally).
if (process.env.NODE_ENV === 'development') {
  app.use("/api-docs", swaggerUi.serve, swaggerUi.setup(swaggerSpec));
}

//? Morgan console logger
app.use(morgan("dev"));
app.use(morganSuccessHandler);
app.use(morganErrorHandler);

// MCP connector (Claude, ChatGPT, Gemini…): discovery, OAuth and /mcp.
// Mounted BEFORE the browser-oriented middleware below — its callers are
// chatbot servers that share IPs and authenticate with bearer tokens, so the
// origin whitelist, bot filter, per-IP limiter and GET dedup must not apply.
// The router brings its own CORS, body parsing and per-learner limits.
app.use(createMcpProtocolRouter());

// Learnrithm AI for Developers (/developers/*): partner servers call it with
// bearer API keys, so it sits before the browser middleware for the same
// reason as MCP. It sends no CORS headers and brings its own limits.
app.use(createDeveloperRouter());

// Web app browser-error beacons: own CORS (web origins only), 16KB cap, per-IP
// + global limits, always 204. Before the global middleware for the same
// reason as MCP (sendBeacon is text/plain and must never be 403/429ed noisily).
app.use(clientErrorsRouter);

// Handle options credentials check - before CORS!
app.use(credentials);

// Cross Origin Resource Sharing
app.use(cors(corsOptions));

// Enhanced Origin Enforcement Middleware with Bot Detection
app.use(enhancedOriginEnforcement);

// Global RateLimiter to protect against DDoS and brute force attacks.
app.use(rateLimiterMiddleware);

// Parse urlencoded and json request bodies
// Increased limits to handle AI-generated course content which can be very large
app.use(express.urlencoded({ limit: "10mb", extended: true }));
// Polar webhooks are Standard-Webhooks signed over the RAW body — capture it
// BEFORE the global JSON parser consumes the stream (capture parses + marks
// req._body so the parser below skips cleanly). Must stay above express.json().
// Both reachable paths are covered: the direct /v2 mount and the /api/v2 one.
app.use("/v2/payment/polar/webhook", polarRawBodyCapture);
app.use("/api/v2/payment/polar/webhook", polarRawBodyCapture);

app.use(express.json({ limit: "10mb" }));

// Middleware for cookies
app.use(cookieParser());

// Attach metadata (req time, IP, user agent) to request object
app.use(attachMetadata);

// Dedup GET requests: coalesces identical concurrent requests (React StrictMode,
// overlapping component mounts) into a single upstream call.
// NOTE: Safe before auth — it only reads req.user if populated; anonymous
// coalescing uses req.ip as fallback key.
app.use(requestDedupMiddleware);

// Compress response bodies
app.use(compression());

// Disable "x-powered-by Express" in the request header
app.disable("x-powered-by");

// PassportJS JWT authentication
app.use(passport.initialize());
passport.use("jwt", jwtStrategy);

// ADD SENTRY AUTH EVENT TRACKING
app.use(trackAuthEvents());

// Add a middleware to log all requests for debugging
// Add request logging middleware for debugging
app.use((req: Request, res: Response, next) => {
  if (process.env.NODE_ENV === 'development') {
    logger.debug("Request", `${req.method} ${req.url}`);
  }
  next();
});

// ADD SENTRY USER CONTEXT MIDDLEWARE
app.use(sentryUserContextMiddleware);

// API routes
app.use("/v2/payment", paymentRoutes); // Direct mount for Polar webhooks (Polar calls /v2/payment/polar/webhook)
app.use("/v2/payment/paystack", paystackRoutes); // Direct mount for Paystack webhooks (bypasses auth)
app.use("/api/webhooks/revenuecat", express.json(), revenuecatRoutes); // RevenueCat webhooks (bypasses auth)
app.use("/api/webhooks/telegram", express.json(), telegramWebhookRoutes); // Telegram bot commands (secret-token auth, bypasses JWT)
app.use("/api/v2", apiV2Routes);

// ADD SENTRY ERROR HANDLER - BEFORE GLOBAL ERROR HANDLER
// Note: Error handling is automatically handled by the expressIntegration in sentry.init()

// ADD SENTRY ERROR TRACKER
app.use(sentryErrorTracker);

// Global error handling (must be after all routes)
app.use(errorHandler);

// Export app for testing
export { app };

/**
 * Initialize all schedulers asynchronously to prevent blocking server startup
 * Each scheduler is wrapped in try-catch to prevent one failure from affecting others
 */
async function initializeSchedulersAsync(): Promise<void> {
  try {
    // Define all schedulers with their initialization functions
    // NOTE: monitoredJob is used inside individual scheduler functions to wrap job callbacks,
    // not here for the initialization functions
    const schedulerConfigs = [
      {
        name: "Inactive User Email",
        initFunction: initInactiveUserEmailScheduler
      },
      {
        name: "Subscription Follow-Up",
        initFunction: initSubscriptionFollowUpScheduler
      },
      {
        name: "Parent Subscription Reminder",
        initFunction: initParentSubscriptionReminderScheduler
      },
      {
        name: "Assignment Reminder",
        initFunction: initAssignmentReminderScheduler
      },
      {
        name: "Streak Reminder",
        initFunction: initStreakReminderScheduler
      },
      {
        name: "Notification Engine",
        initFunction: initNotificationEngineScheduler
      },
      {
        name: "Study Pushes (assignments + quizzes)",
        initFunction: initStudyPushScheduler
      },
      {
        // No cron of its own: joins the study-push tick (league rollover,
        // league / coin / Pro-pass pushes, Pro-pass expiry) and hooks awards.
        name: "XP Economy (leagues + shop pushes)",
        initFunction: initXpEconomy
      },
      {
        name: "Analytics System",
        initFunction: initAnalyticsSystem
      },
      {
        name: "Telegram Founder Digests",
        initFunction: initTelegramDigestScheduler
      },
      {
        name: "Partner Services",
        initFunction: initPartnerServices
      },
      {
        name: "Subscription Reconciliation",
        initFunction: startReconciliationJob
      },
      {
        name: "Expired Pro Sweep",
        initFunction: initExpirySweepScheduler
      },
      {
        name: "Daily Assignment Generator",
        initFunction: initDailyAssignmentScheduler
      },
      {
        name: "Assignment Reminder (Jerry)",
        initFunction: initAssignmentReminderJerryScheduler
      },
      {
        name: "Jerry's Path (weekly agent pass)",
        initFunction: initAgentPathScheduler
      }
    ];

    // Initialize all schedulers in parallel with proper error handling
    await initializeSchedulers(schedulerConfigs);

    // Setup periodic job health monitoring
    setupJobHealthMonitoring();
  } catch (error) {
    logger.error("Schedulers", `Critical error during scheduler initialization: ${error instanceof Error ? error.message : String(error)}`);
    // Don't crash the server if schedulers fail - the server should still start
  }
}

async function startServer() {
  try {
    // Connect to the MongoDB database
    await prisma.$connect();
    logger.database("MongoDB Connection", "Successfully connected to MongoDB ðŸ²");

    // Log database connection details in a clean format
    logger.database("Database Info", `Name: ${ENV.DB_NAME}`);
    logger.database("Database Info", `Host: ${ENV.DB_HOST}:${ENV.DB_PORT}`);
    logger.database("Database Info", `User: ${ENV.DB_USER}`);

    // Respan LLM tracing — logging only, never in the request path.
    // No-op without RESPAN_API_KEY; failures are swallowed inside.
    await initRespan();

    // Determine port
    const port = process.env.PORT || 8080;

    // Server configuration logging
    logger.startup("Server Configuration", "Initializing Express server");
    logger.system("Environment", process.env.NODE_ENV || 'development');
    logger.system("Port", port.toString());

    // Telegram alerting loop (dependency watch, heartbeats, deduped repeats)
    try { installMonitoring(); } catch { /* alerting must never block boot */ }

    // Start server
    const server = app.listen(port, '0.0.0.0', () => {
      logger.success("Server Started", `Express server listening on port ${port}`);
      ensureXpCollections().catch(() => {});
      // Presence only — never the value.
      logger.info("AI Teacher", `cartesia configured: ${process.env.CARTESIA_API_KEY ? "yes" : "no"}`);
      logger.server("Server Ready", "All systems operational âœ…");
    });

    // Add error handling for the server
    server.on("error", (error) => {
      console.error(`[SERVER] Server error:`, error);
    });

    // Initialize schedulers asynchronously to avoid blocking server startup
    initializeSchedulersAsync();
  } catch (error) {
    logger.error("Failed to connect to database", error as string);
    process.exit(1);
  }
}

void startServer();
